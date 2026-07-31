import { randomUUID } from 'node:crypto';
import type {
  AgentSession,
  ApprovalRequest,
  DoctorReport,
  Logger,
  UserResponse,
  Workspace,
  WorkspaceProvider,
} from '@pied/plugin-api';
import {
  canTransition,
  type AgentState,
  type DomainEvent,
  type Origin,
  type StatusSnapshot,
  type TaskSpec,
} from '@pied/shared';
import type { PiedConfig } from './config.js';
import type { EventLog } from './eventlog.js';
import type { PluginRegistry } from './plugins/registry.js';
import {
  applyEvent,
  emptyWorld,
  toAgentSnapshot,
  toPlanSnapshot,
  type AgentRecord,
  type WorldState,
} from './projection.js';
import { buildGuardPolicy } from './publish/guard.js';
import { findStaleAgents } from './publish/overlap.js';
import { runDoctor } from './doctor/index.js';

export class EngineError extends Error {
  readonly code: string;
  readonly hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }
}

export interface EngineOptions {
  readonly projectDir: string;
  readonly eventLog: EventLog;
  readonly registry: PluginRegistry;
  readonly config: PiedConfig;
  readonly logger: Logger;
  readonly newId?: () => string;
}

/**
 * The core. Owns derived state, live agent sessions, workspace leases, and the
 * publish gate.
 *
 * Every surface (web, CLI, MCP) reaches this through CommandBus and nothing
 * else. There is no method here that a surface can call directly, and no
 * surface-specific behavior inside — that separation is what keeps a headless
 * run and a browser run from drifting into two different products.
 */
export class Engine {
  readonly #opts: EngineOptions;
  readonly #log: EventLog;
  readonly #registry: PluginRegistry;
  readonly #logger: Logger;
  readonly #newId: () => string;

  #world: WorldState = emptyWorld();
  #vcs: { id: string; provider: WorkspaceProvider } | undefined;
  readonly #sessions = new Map<string, AgentSession>();
  readonly #workspaces = new Map<string, Workspace>();

  constructor(opts: EngineOptions) {
    this.#opts = opts;
    this.#log = opts.eventLog;
    this.#registry = opts.registry;
    this.#logger = opts.logger;
    this.#newId = opts.newId ?? (() => randomUUID());
  }

  /**
   * Rebuild state from the log, then decide what to do with agents that were
   * mid-flight when the daemon stopped.
   *
   * Replay restores the *view*. It cannot restore a child process, so an agent
   * that was RUNNING or BLOCKED_ON_USER is only revived when its provider can
   * resume and re-attach actually succeeds. Everything else becomes ORPHANED
   * with its workspace lease intact — never silently dropped, because that
   * workspace may hold the only copy of the work.
   */
  async init(): Promise<void> {
    this.#world = emptyWorld();
    for (const stored of this.#log.read(0)) applyEvent(this.#world, stored);

    this.#vcs = await this.#registry.detectVcs(this.#opts.projectDir);
    if (!this.#vcs) {
      this.#logger.warn('no vcs plugin claimed the project directory', {
        dir: this.#opts.projectDir,
      });
    }

    this.#emit({ type: 'daemon.started', version: '0.1.0' });
    await this.#recoverAgents();
  }

  async #recoverAgents(): Promise<void> {
    const revivable: AgentState[] = ['RUNNING', 'BLOCKED_ON_USER', 'REVALIDATING', 'PROVISIONING'];
    for (const agent of this.#world.agents.values()) {
      if (!revivable.includes(agent.state)) continue;

      const adapter = this.#registry.provider(agent.spec.provider);
      const canResume =
        adapter?.capabilities.resume === true &&
        agent.providerSessionId !== undefined &&
        agent.workspaceRoot !== undefined;

      if (!canResume) {
        this.#transition(agent.agentId, 'ORPHANED', 'daemon restarted; provider cannot resume');
        continue;
      }

      try {
        const session = await adapter!.start({
          agentId: agent.agentId,
          task: agent.spec.instruction,
          cwd: agent.workspaceRoot!,
          ...(agent.spec.model === undefined ? {} : { model: agent.spec.model }),
          guard: buildGuardPolicy(agent.workspaceRoot!),
          resume: { providerSessionId: agent.providerSessionId! },
          ...(agent.spec.validateCommand === undefined
            ? {}
            : { validateCommand: agent.spec.validateCommand }),
        });
        this.#sessions.set(agent.agentId, session);
        void this.#pump(agent.agentId, session);
        this.#logger.info('re-attached agent after restart', { agentId: agent.agentId });
      } catch (err) {
        this.#transition(
          agent.agentId,
          'ORPHANED',
          `re-attach failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ---------------------------------------------------------------- emitting

  #emit(event: DomainEvent): void {
    const stored = this.#log.append(event);
    applyEvent(this.#world, stored);
  }

  #transition(agentId: string, to: AgentState, reason?: string): void {
    const agent = this.#world.agents.get(agentId);
    if (!agent) throw new EngineError('agent.unknown', `no agent ${agentId}`);
    const from = agent.state;
    if (from === to) return;
    if (!canTransition(from, to)) {
      throw new EngineError(
        'state.illegal',
        `illegal transition ${from} -> ${to} for ${agentId}`,
        'This is a bug in Pied, not in your project. Please report the sequence of events.',
      );
    }
    this.#emit({
      type: 'agent.state',
      agentId,
      from,
      to,
      ...(reason === undefined ? {} : { reason }),
    });
    void this.#registry.notifyStateChange({
      agentId,
      from,
      to,
      at: new Date().toISOString(),
    });
  }

  // ------------------------------------------------------------------- plans

  proposePlan(tasks: readonly TaskSpec[], origin: Origin, note?: string): { planId: string } {
    if (tasks.length === 0) throw new EngineError('plan.empty', 'a plan needs at least one task');
    const planId = this.#newId();
    this.#emit({
      type: 'plan.proposed',
      planId,
      origin,
      tasks,
      ...(note === undefined ? {} : { note }),
    });
    return { planId };
  }

  async approvePlan(planId: string, origin: Origin): Promise<{ agentIds: string[] }> {
    const plan = this.#world.plans.get(planId);
    if (!plan) throw new EngineError('plan.unknown', `no plan ${planId}`);
    if (plan.status !== 'proposed') {
      throw new EngineError('plan.settled', `plan ${planId} is already ${plan.status}`);
    }
    this.#emit({ type: 'plan.approved', planId, origin });

    const agentIds: string[] = [];
    for (const task of plan.tasks) {
      const agentId = this.#newId();
      this.#emit({ type: 'agent.created', agentId, planId, spec: task });
      agentIds.push(agentId);
    }
    // Start after all agents exist so the UI shows the whole fan-out at once.
    for (const agentId of agentIds) void this.#startAgent(agentId);
    return { agentIds };
  }

  rejectPlan(planId: string, origin: Origin, reason?: string): { planId: string } {
    const plan = this.#world.plans.get(planId);
    if (!plan) throw new EngineError('plan.unknown', `no plan ${planId}`);
    this.#emit({
      type: 'plan.rejected',
      planId,
      origin,
      ...(reason === undefined ? {} : { reason }),
    });
    return { planId };
  }

  /** Single-task shortcut: proposes and approves in one step. */
  async dispatch(task: TaskSpec, origin: Origin): Promise<{ agentId: string }> {
    const { planId } = this.proposePlan([task], origin, 'direct dispatch');
    const { agentIds } = await this.approvePlan(planId, origin);
    const agentId = agentIds[0];
    if (!agentId) throw new EngineError('dispatch.failed', 'no agent was created');
    return { agentId };
  }

  // ------------------------------------------------------------------ agents

  async #startAgent(agentId: string): Promise<void> {
    const agent = this.#world.agents.get(agentId);
    if (!agent) return;

    try {
      this.#transition(agentId, 'PROVISIONING');

      const adapter = this.#registry.provider(agent.spec.provider);
      if (!adapter) {
        throw new EngineError(
          'provider.missing',
          `no provider plugin with id "${agent.spec.provider}"`,
          `Run \`pied plugin list\` to see what is loaded.`,
        );
      }
      if (!this.#vcs) {
        throw new EngineError(
          'vcs.missing',
          `no vcs plugin claimed ${this.#opts.projectDir}`,
          'Is this a git repository? Run `pied doctor --json`.',
        );
      }

      const ws = await this.#vcs.provider.acquire(agent.spec.taskId);
      this.#workspaces.set(agentId, ws);
      this.#emit({
        type: 'workspace.acquired',
        agentId,
        workspaceId: ws.id,
        root: ws.root,
        handle: ws.handle,
      });

      const session = await adapter.start({
        agentId,
        task: agent.spec.instruction,
        cwd: ws.root,
        ...(agent.spec.model === undefined ? {} : { model: agent.spec.model }),
        guard: buildGuardPolicy(ws.root),
        ...(agent.spec.validateCommand === undefined
          ? {}
          : { validateCommand: agent.spec.validateCommand }),
      });
      this.#sessions.set(agentId, session);
      this.#transition(agentId, 'RUNNING');
      void this.#pump(agentId, session);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#emit({ type: 'agent.error', agentId, message });
      try {
        this.#transition(agentId, 'FAILED', message);
      } catch {
        // already terminal
      }
    }
  }

  async #pump(agentId: string, session: AgentSession): Promise<void> {
    try {
      for await (const ev of session.events) {
        switch (ev.kind) {
          case 'session':
            this.#emit({ type: 'agent.session', agentId, providerSessionId: ev.providerSessionId });
            break;
          case 'text':
          case 'thinking':
            this.#emit({ type: 'agent.output', agentId, stream: ev.kind, text: ev.text });
            break;
          case 'tool':
            this.#emit({
              type: 'agent.tool',
              agentId,
              name: ev.name,
              input: ev.input,
              status: ev.status,
            });
            break;
          case 'ask':
            this.#emit({
              type: 'agent.ask',
              agentId,
              requestId: ev.requestId,
              question: ev.question,
              ...(ev.options === undefined ? {} : { options: ev.options }),
            });
            this.#safeTransition(agentId, 'BLOCKED_ON_USER');
            break;
          case 'approve':
            this.#emit({
              type: 'agent.approvalRequested',
              agentId,
              requestId: ev.requestId,
              tool: ev.tool,
              input: ev.input,
            });
            this.#safeTransition(agentId, 'BLOCKED_ON_USER');
            break;
          case 'guardDenied':
            this.#emit({
              type: 'guard.denied',
              agentId,
              command: ev.command,
              pattern: ev.pattern,
            });
            break;
          case 'error':
            this.#emit({ type: 'agent.error', agentId, message: ev.message });
            this.#safeTransition(agentId, 'FAILED', ev.message);
            break;
          case 'done':
            await this.#onTurnComplete(agentId);
            break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#emit({ type: 'agent.error', agentId, message });
      this.#safeTransition(agentId, 'FAILED', message);
    }
  }

  /** Transition that tolerates an already-terminal agent instead of throwing mid-stream. */
  #safeTransition(agentId: string, to: AgentState, reason?: string): void {
    try {
      this.#transition(agentId, to, reason);
    } catch (err) {
      this.#logger.debug('skipped transition', {
        agentId,
        to,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async #onTurnComplete(agentId: string): Promise<void> {
    const agent = this.#world.agents.get(agentId);
    const ws = this.#workspaces.get(agentId);
    if (!agent || !ws || !this.#vcs) return;

    this.#safeTransition(agentId, 'READY_FOR_REVIEW');

    const changed = await this.#vcs.provider.changedFiles(ws);
    if (changed.length === 0) {
      this.#logger.info('agent finished with no changes', { agentId });
      return;
    }
    this.#emit({ type: 'publish.requested', agentId, changedFiles: [...changed] });
    this.#safeTransition(agentId, 'AWAITING_APPROVAL');
  }

  async answer(agentId: string, requestId: string, text: string, origin: Origin): Promise<void> {
    const session = this.#requireSession(agentId);
    // Resume the provider first. Recording RUNNING before a respond() that
    // throws (a stale requestId, a closed session) would leave the log claiming
    // the agent is working when nothing was actually unblocked.
    await session.respond(requestId, { type: 'answer', text });
    this.#emit({
      type: 'agent.responded',
      agentId,
      requestId,
      origin,
      response: { type: 'answer', text },
    });
    this.#safeTransition(agentId, 'RUNNING');
  }

  async respondTool(
    agentId: string,
    requestId: string,
    decision: 'approve' | 'deny',
    origin: Origin,
    message?: string,
  ): Promise<void> {
    const session = this.#requireSession(agentId);
    const response: UserResponse =
      decision === 'approve'
        ? { type: 'approve' }
        : { type: 'deny', ...(message === undefined ? {} : { message }) };
    // Same ordering rule as answer(): don't claim the agent resumed until it did.
    await session.respond(requestId, response);
    this.#emit({ type: 'agent.responded', agentId, requestId, origin, response });
    this.#safeTransition(agentId, 'RUNNING');
  }

  async interrupt(agentId: string): Promise<void> {
    await this.#requireSession(agentId).interrupt();
  }

  async discard(agentId: string): Promise<void> {
    const session = this.#sessions.get(agentId);
    if (session) {
      await session.close().catch(() => undefined);
      this.#sessions.delete(agentId);
    }
    const ws = this.#workspaces.get(agentId);
    if (ws && this.#vcs) {
      await this.#vcs.provider.release(ws, 'discarded');
      this.#emit({ type: 'workspace.released', agentId, workspaceId: ws.id, reason: 'discarded' });
      this.#workspaces.delete(agentId);
    }
    this.#safeTransition(agentId, 'DISCARDED');
  }

  #requireSession(agentId: string): AgentSession {
    const session = this.#sessions.get(agentId);
    if (!session) {
      const agent = this.#world.agents.get(agentId);
      if (agent?.state === 'ORPHANED') {
        throw new EngineError(
          'agent.orphaned',
          `agent ${agentId} has no live session (orphaned by a daemon restart)`,
          'Its workspace is still leased. Inspect the diff with `pied diff`, then discard it or start a fresh agent on the same task.',
        );
      }
      throw new EngineError('agent.noSession', `agent ${agentId} has no live session`);
    }
    return session;
  }

  // ----------------------------------------------------------------- publish

  async requestPublish(agentId: string): Promise<void> {
    const ws = this.#workspaces.get(agentId);
    if (!ws || !this.#vcs) throw new EngineError('workspace.missing', `agent ${agentId} has no workspace`);
    const changed = await this.#vcs.provider.changedFiles(ws);
    this.#emit({ type: 'publish.requested', agentId, changedFiles: [...changed] });
    this.#safeTransition(agentId, 'AWAITING_APPROVAL');
  }

  /**
   * The human gate. Reachable only from `web` and `cli` — CommandBus rejects any
   * other origin, and no MCP tool maps to this command.
   *
   * Note that the LLM is nowhere in this call path: the core invokes
   * `WorkspaceProvider.publish()` itself, after the approval event is durable.
   */
  async approvePublish(
    agentId: string,
    origin: Origin,
  ): Promise<{ ok: boolean; ref?: string; detail: string }> {
    const agent = this.#world.agents.get(agentId);
    if (!agent) throw new EngineError('agent.unknown', `no agent ${agentId}`);
    if (agent.state !== 'AWAITING_APPROVAL') {
      throw new EngineError(
        'publish.notReady',
        `agent ${agentId} is ${agent.state}, expected AWAITING_APPROVAL`,
      );
    }
    const ws = this.#workspaces.get(agentId);
    if (!ws || !this.#vcs) throw new EngineError('workspace.missing', `agent ${agentId} has no workspace`);

    this.#emit({ type: 'publish.approved', agentId, origin });
    this.#transition(agentId, 'PUBLISHING');

    const result = await this.#vcs.provider.publish(ws);
    this.#emit({
      type: 'publish.completed',
      agentId,
      ok: result.ok,
      ...(result.ref === undefined ? {} : { ref: result.ref }),
      detail: result.detail,
    });

    if (!result.ok) {
      // The usual cause is that someone else landed first. Route through the
      // rebase path rather than failing outright.
      this.#safeTransition(agentId, 'NEEDS_REBASE', result.detail);
      void this.#rebase(agentId);
      return { ok: false, detail: result.detail };
    }

    this.#transition(agentId, 'PUBLISHED');
    await this.#vcs.provider.release(ws, 'published');
    this.#emit({ type: 'workspace.released', agentId, workspaceId: ws.id, reason: 'published' });
    this.#workspaces.delete(agentId);
    const session = this.#sessions.get(agentId);
    if (session) {
      await session.close().catch(() => undefined);
      this.#sessions.delete(agentId);
    }

    void this.#registry.notifyPublished({
      agentId,
      taskId: agent.spec.taskId,
      ...(result.ref === undefined ? {} : { ref: result.ref }),
      changedFiles: [...agent.changedFiles],
      at: new Date().toISOString(),
    });

    // Anyone touching the same files is now stale.
    for (const stale of findStaleAgents(agentId, agent.changedFiles, this.#world.agents.values())) {
      this.#safeTransition(
        stale.agentId,
        'NEEDS_REBASE',
        `overlaps published change in ${stale.files.join(', ')}`,
      );
      void this.#rebase(stale.agentId);
    }

    return { ok: true, ...(result.ref === undefined ? {} : { ref: result.ref }), detail: result.detail };
  }

  /**
   * Sync a stale agent and put it back through validation.
   *
   * Re-running the validation command is the point: a merge that applies cleanly
   * still proves nothing about whether the change works against the new tree.
   */
  async #rebase(agentId: string): Promise<void> {
    const ws = this.#workspaces.get(agentId);
    const agent = this.#world.agents.get(agentId);
    if (!ws || !agent || !this.#vcs) return;

    try {
      const { conflicts } = await this.#vcs.provider.syncLatest(ws);
      if (conflicts.length > 0) {
        this.#safeTransition(
          agentId,
          'BLOCKED_ON_USER',
          `unresolved conflicts: ${conflicts.join(', ')}`,
        );
        return;
      }
      this.#safeTransition(agentId, 'REVALIDATING');

      const session = this.#sessions.get(agentId);
      if (!session) {
        // No live session to re-validate with; surface it rather than pretending.
        this.#safeTransition(agentId, 'READY_FOR_REVIEW', 'rebased but not re-validated');
        return;
      }
      const cmd = agent.spec.validateCommand;
      await session.send(
        cmd
          ? `Your workspace was rebased onto newly published changes. Re-run \`${cmd}\` and report whether it still passes. Fix anything that broke.`
          : `Your workspace was rebased onto newly published changes. Re-check that your change still holds and report.`,
      );
    } catch (err) {
      this.#safeTransition(
        agentId,
        'BLOCKED_ON_USER',
        `sync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ----------------------------------------------------------------- queries

  async status(): Promise<StatusSnapshot> {
    let capacity: StatusSnapshot['capacity'] = null;
    if (this.#vcs) {
      try {
        const c = await this.#vcs.provider.capacity();
        capacity = { available: c.available, total: c.total };
      } catch {
        capacity = null;
      }
    }
    return {
      agents: [...this.#world.agents.values()].map(toAgentSnapshot),
      plans: [...this.#world.plans.values()].map(toPlanSnapshot),
      capacity,
    };
  }

  async diff(agentId: string, file?: string): Promise<string> {
    const ws = this.#workspaces.get(agentId);
    if (!ws || !this.#vcs) {
      throw new EngineError(
        'workspace.missing',
        `agent ${agentId} has no workspace`,
        'A published or discarded agent has already given its workspace back.',
      );
    }
    return this.#vcs.provider.diff(ws, file);
  }

  events(sinceSeq = 0) {
    return this.#log.read(sinceSeq);
  }

  async doctor(): Promise<DoctorReport> {
    return runDoctor({
      registry: this.#registry,
      config: this.#opts.config,
      projectDir: this.#opts.projectDir,
      vcsDetected: this.#vcs?.id,
    });
  }

  pluginList() {
    return { plugins: this.#registry.statuses() };
  }

  /**
   * Extension-initiated outbound approval.
   *
   * Phase 1 ships no generic approval surface, so this denies. Denying is the
   * safe default — an unimplemented approval path must not become an implicit
   * "yes" for something that leaves the machine.
   */
  async requestUserApproval(request: ApprovalRequest): Promise<boolean> {
    this.#logger.warn('extension approval request denied (no approval surface yet)', {
      title: request.title,
      outboundTo: request.outboundTo ?? 'unknown',
    });
    return false;
  }

  get world(): WorldState {
    return this.#world;
  }

  agentRecord(agentId: string): AgentRecord | undefined {
    return this.#world.agents.get(agentId);
  }

  async shutdown(): Promise<void> {
    for (const [, session] of this.#sessions) await session.close().catch(() => undefined);
    this.#sessions.clear();
    await this.#registry.dispose();
  }
}
