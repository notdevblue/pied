import { randomUUID } from 'node:crypto';
import type {
  AgentAdapter,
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
  PIED_VERSION,
  TERMINAL_STATES,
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
  pendingApprovals,
  toAgentSnapshot,
  toPlanSnapshot,
  type AgentRecord,
  type WorldState,
} from './projection.js';
import { buildGuardPolicy, buildReadOnlyGuardPolicy } from './publish/guard.js';
import { findStaleAgents } from './publish/overlap.js';
import { runDoctor } from './doctor/index.js';
import {
  PLAN_SCHEMA,
  parsePlan,
  toTaskSpecs,
  type ProposedPlan,
} from './orchestrator/plan-schema.js';
import { orchestratorPrompt } from './orchestrator/prompt.js';
import { runShell, tail } from './shell.js';

/**
 * What a worker is actually told, as opposed to what the user asked for.
 *
 * `validateCommand` used to reach the agent only on the rebase path, so
 * `--validate "npm test"` meant "re-run this if you get rebased" — not what the
 * flag name says, and the agent finished without ever running it. Composed here
 * rather than in a provider so every provider behaves the same, and kept out of
 * the stored `spec.instruction` so the log keeps the user's words.
 */
export function workerTask(spec: TaskSpec): string {
  if (spec.validateCommand === undefined) return spec.instruction;
  return (
    `${spec.instruction}\n\n` +
    `Before you report this done, run \`${spec.validateCommand}\` in this workspace and ` +
    `include its actual result. If it fails, fix the cause and run it again. ` +
    `Do not describe the change as working on the strength of having written it.`
  );
}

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
  /** Where plugins were looked for. Reported by `doctor` when none were found. */
  readonly pluginDirs?: readonly string[];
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
  #stopped = false;
  #vcs: { id: string; provider: WorkspaceProvider } | undefined;
  readonly #sessions = new Map<string, AgentSession>();
  readonly #workspaces = new Map<string, Workspace>();
  readonly #pendingApprovals = new Map<string, (approved: boolean) => void>();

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

    this.#emit({ type: 'daemon.started', version: PIED_VERSION });
    await this.#recoverAgents();
  }

  async #recoverAgents(): Promise<void> {
    const revivable: AgentState[] = ['RUNNING', 'BLOCKED_ON_USER', 'REVALIDATING', 'PROVISIONING'];
    for (const agent of this.#world.agents.values()) {
      if (!revivable.includes(agent.state)) continue;

      const adapter = this.#registry.provider(agent.spec.provider);
      // An orchestrator works in the project directory, so it needs no lease to
      // come back — only a resumable session.
      const cwd =
        agent.kind === 'orchestrator' ? this.#opts.projectDir : agent.workspaceRoot;
      const canResume =
        adapter?.capabilities.resume === true &&
        agent.providerSessionId !== undefined &&
        cwd !== undefined;

      if (!canResume) {
        this.#transition(agent.agentId, 'ORPHANED', 'daemon restarted; provider cannot resume');
        continue;
      }

      try {
        const session = await adapter!.start({
          agentId: agent.agentId,
          task: agent.kind === 'orchestrator' ? agent.spec.instruction : workerTask(agent.spec),
          cwd: cwd!,
          ...(agent.spec.model === undefined ? {} : { model: agent.spec.model }),
          guard:
            agent.kind === 'orchestrator'
              ? buildReadOnlyGuardPolicy(cwd!)
              : buildGuardPolicy(cwd!),
          ...(agent.kind === 'orchestrator' ? { outputSchema: PLAN_SCHEMA } : {}),
          resume: { providerSessionId: agent.providerSessionId! },
          ...(agent.spec.validateCommand === undefined
            ? {}
            : { validateCommand: agent.spec.validateCommand }),
        });
        this.#sessions.set(agent.agentId, session);
        // The state does not change on a successful re-attach, so #transition
        // does not fire — but the old session's questions died with it just the
        // same, and offering them again would be offering a dead requestId.
        this.#cancelPending(agent.agentId, 'the daemon restarted before this was decided');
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
    // Agent pumps and rebases are fire-and-forget, so they can still be mid-flight
    // when the daemon shuts down. Dropping their writes here is correct: the log
    // is already closed, and the alternative is an unhandled rejection during an
    // otherwise clean exit. EventLog itself still throws on a write after close,
    // so a write from anywhere that is *not* winding down stays loud.
    if (this.#stopped) {
      this.#logger.debug('dropped event after shutdown', { type: event.type });
      return;
    }
    const stored = this.#log.append(event);
    applyEvent(this.#world, stored);
  }

  #transition(agentId: string, to: AgentState, reason?: string): void {
    if (this.#stopped) return;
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
    if (TERMINAL_STATES.includes(to) || to === 'ORPHANED') {
      this.#cancelPending(agentId, `the agent ended as ${to} before anyone decided`);
    }

    void this.#registry.notifyStateChange({
      agentId,
      from,
      to,
      at: new Date().toISOString(),
    });
  }

  /**
   * Close out questions and permission requests nobody can answer any more.
   *
   * A request lives on the Promise its session returned from `canUseTool`. When
   * that session goes — the agent was discarded, it failed, a restart could not
   * re-attach it — the Promise goes with it, and any request still outstanding
   * became unanswerable. Left in the fold they kept showing up in `pied status`
   * with a `pied allow ...` line next to them that could only ever error.
   *
   * Recorded as an explicit denial rather than quietly dropped, for the same
   * reason a pending outbound approval resolves to `false` on shutdown: a
   * question nobody answered is not a yes, and the log should say so.
   */
  #cancelPending(agentId: string, why: string): void {
    const agent = this.#world.agents.get(agentId);
    if (!agent || agent.pending.length === 0) return;
    for (const request of [...agent.pending]) {
      this.#emit({
        type: 'agent.responded',
        agentId,
        requestId: request.requestId,
        response: { type: 'deny', message: why },
        // Not 'cli': no person decided this, and the log should not imply one did.
        origin: 'system',
      });
    }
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
      this.#emit({ type: 'agent.created', agentId, planId, spec: task, kind: 'worker' });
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

  // ----------------------------------------------------------- orchestrator

  /**
   * Hand a request to the orchestrator.
   *
   * It is an ordinary agent session with three differences: no workspace (it
   * reads the real checkout, so a copy would be the wrong thing to look at), a
   * read-only guard, and an output schema. Everything else — the question round
   * trip, the tab, the event log — is the same machinery the workers use, which
   * is why this adds no new surface for the user to learn.
   *
   * It produces a proposal and stops. Turning that into agents is
   * `plan.approve`, which only a person can call.
   */
  async requestPlan(
    request: string,
    origin: Origin,
    model?: string,
  ): Promise<{ agentId: string }> {
    const providerId =
      this.#opts.config.defaultProvider ?? this.#registry.providerIds()[0] ?? 'claude';
    const adapter = this.#registry.provider(providerId);
    if (!adapter) {
      throw new EngineError(
        'provider.missing',
        `no provider plugin with id "${providerId}"`,
        'Run `pied plugin list` to see what is loaded.',
      );
    }
    if (!adapter.capabilities.structuredOutput) {
      throw new EngineError(
        'provider.noStructuredOutput',
        `provider "${providerId}" cannot return structured output, so it cannot host the orchestrator`,
        'Set "defaultProvider" in pied.config.json to one that can, or dispatch tasks directly with `pied dispatch`.',
      );
    }

    const agentId = this.#newId();
    const spec: TaskSpec = {
      taskId: `ask-${agentId.slice(0, 8)}`,
      title: request.length > 60 ? `${request.slice(0, 57)}...` : request,
      instruction: request,
      provider: providerId,
      ...(model === undefined ? {} : { model }),
    };

    this.#emit({
      type: 'agent.created',
      agentId,
      planId: `ask-${agentId}`,
      spec,
      kind: 'orchestrator',
    });
    this.#logger.info('orchestrator asked', { agentId, origin });
    void this.#startAgent(agentId);
    return { agentId };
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
      const session =
        agent.kind === 'orchestrator'
          ? await this.#startOrchestratorSession(adapter, agent.spec)
          : await this.#startWorkerSession(adapter, agentId, agent.spec);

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

  async #startWorkerSession(
    adapter: AgentAdapter,
    agentId: string,
    spec: TaskSpec,
  ): Promise<AgentSession> {
    if (!this.#vcs) {
      throw new EngineError(
        'vcs.missing',
        `no vcs plugin claimed ${this.#opts.projectDir}`,
        'Is this a git repository? Run `pied doctor --json`.',
      );
    }
    const ws = await this.#vcs.provider.acquire(spec.taskId);
    this.#workspaces.set(agentId, ws);
    this.#emit({
      type: 'workspace.acquired',
      agentId,
      workspaceId: ws.id,
      root: ws.root,
      handle: ws.handle,
    });

    await this.#provisionWorkspace(agentId, ws);

    return adapter.start({
      agentId,
      task: workerTask(spec),
      cwd: ws.root,
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(this.#effortFor(spec) === undefined ? {} : { effort: this.#effortFor(spec) }),
      guard: buildGuardPolicy(ws.root),
      ...(spec.validateCommand === undefined ? {} : { validateCommand: spec.validateCommand }),
    });
  }

  /**
   * Make a fresh workspace buildable before the agent is allowed to touch it.
   *
   * A checkout is not a buildable tree — `node_modules`, a venv, `obj/` and
   * every other untracked artifact are missing — so an agent dropped straight
   * into one can edit code but cannot compile or test what it wrote, and will
   * report success it never verified. Which command fixes that is a property of
   * the project, not of git or Perforce, which is why it lives here rather than
   * in a VCS plugin.
   *
   * Throwing leaves the agent FAILED with the command and its output, and the
   * lease held: the workspace already exists and may be worth inspecting.
   */
  async #provisionWorkspace(agentId: string, ws: Workspace): Promise<void> {
    const command = this.#opts.config.workspace.setup;
    if (!command || !ws.fresh) return;

    this.#emit({ type: 'workspace.setup', agentId, command, phase: 'start' });
    const startedAt = Date.now();
    const result = await runShell(ws.root, command, this.#opts.config.workspace.setupTimeoutMs);
    const durationMs = Date.now() - startedAt;

    if (result.code !== 0) {
      const detail = tail(result.stderr || result.stdout, 2000);
      this.#emit({
        type: 'workspace.setup',
        agentId,
        command,
        phase: 'failed',
        detail,
        durationMs,
      });
      throw new EngineError(
        'workspace.setupFailed',
        `workspace.setup ("${command}") exited ${result.code} in ${ws.root}: ${detail}`,
        'Fix the command with `pied config set workspace.setup "<cmd>"`, or run it by hand in that workspace and dispatch again.',
      );
    }

    this.#emit({
      type: 'workspace.setup',
      agentId,
      command,
      phase: 'ok',
      detail: `finished in ${Math.round(durationMs / 1000)}s`,
      durationMs,
    });
  }

  async #startOrchestratorSession(adapter: AgentAdapter, spec: TaskSpec): Promise<AgentSession> {
    let available: number | null = null;
    if (this.#vcs) {
      try {
        available = (await this.#vcs.provider.capacity()).available;
      } catch {
        available = null;
      }
    }

    const workerProvider =
      this.#opts.config.defaultProvider ?? this.#registry.providerIds()[0] ?? spec.provider;

    // Extension capability reaches the model here and nowhere else. The model
    // picks a tool from its `description` alone, so a contributed tool with a
    // vague one is a tool that never gets called.
    const contributed = this.#registry.orchestratorTools();
    const mcpServers = Object.fromEntries(
      this.#registry.mcpServers('orchestrator').map((m) => [m.name, m.config]),
    );
    if (!adapter.capabilities.customTools && (contributed.length > 0 || Object.keys(mcpServers).length > 0)) {
      this.#logger.warn('provider cannot host contributed tools; the orchestrator runs without them', {
        provider: spec.provider,
        tools: contributed.map((t) => t.tool.name),
      });
    }

    const tools = adapter.capabilities.customTools
      ? contributed.map((c) => ({ definition: c.tool, run: c.run }))
      : [];

    return adapter.start({
      agentId: spec.taskId,
      task: orchestratorPrompt({
        request: spec.instruction,
        projectDir: this.#opts.projectDir,
        workspacesAvailable: available,
        workerProvider,
        ...(this.#opts.config.defaultModel === undefined
          ? {}
          : { workerModel: this.#opts.config.defaultModel }),
      }),
      // The real checkout, not a worktree: planning against a copy would mean
      // reading a snapshot of the project rather than the project.
      cwd: this.#opts.projectDir,
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(this.#effortFor(spec) === undefined ? {} : { effort: this.#effortFor(spec) }),
      guard: buildReadOnlyGuardPolicy(this.#opts.projectDir),
      outputSchema: PLAN_SCHEMA,
      ...(tools.length === 0 ? {} : { tools }),
      ...(Object.keys(mcpServers).length === 0 || !adapter.capabilities.customTools
        ? {}
        : { mcpServers }),
    });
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
              ...(ev.result === undefined ? {} : { result: ev.result }),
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
            await this.#onTurnComplete(agentId, ev.structuredOutput);
            break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#emit({ type: 'agent.error', agentId, message });
      this.#safeTransition(agentId, 'FAILED', message);
    }
  }

  /** The task's own effort if it named one, otherwise whatever the config says. */
  #effortFor(spec: TaskSpec): string | undefined {
    return spec.effort ?? this.#opts.config.defaultEffort;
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

  async #onTurnComplete(agentId: string, structuredOutput?: unknown): Promise<void> {
    const agent = this.#world.agents.get(agentId);
    if (!agent) return;

    if (agent.kind === 'orchestrator') {
      await this.#onOrchestratorComplete(agentId, structuredOutput);
      return;
    }

    const ws = this.#workspaces.get(agentId);
    if (!ws || !this.#vcs) return;

    this.#safeTransition(agentId, 'READY_FOR_REVIEW');

    const changed = await this.#vcs.provider.changedFiles(ws);
    if (changed.length === 0) {
      // Nothing to publish. Leaving it in READY_FOR_REVIEW would read as
      // "waiting on you" when there is nothing to wait for.
      this.#logger.info('agent finished with no changes', { agentId });
      this.#safeTransition(agentId, 'COMPLETED', 'finished with no file changes');
      return;
    }
    this.#emit({ type: 'publish.requested', agentId, changedFiles: [...changed] });
    this.#safeTransition(agentId, 'AWAITING_APPROVAL');
  }

  async #onOrchestratorComplete(agentId: string, structuredOutput: unknown): Promise<void> {
    const agent = this.#world.agents.get(agentId);
    if (!agent) return;

    let plan: ProposedPlan;
    try {
      plan = parsePlan(structuredOutput);
    } catch (err) {
      // A malformed plan fails loudly. Dropping a task silently would leave the
      // user believing five agents were proposed when four were.
      const message = err instanceof Error ? err.message : String(err);
      this.#emit({ type: 'agent.error', agentId, message });
      this.#safeTransition(agentId, 'FAILED', message);
      return;
    }

    const providerId =
      this.#opts.config.defaultProvider ?? this.#registry.providerIds()[0] ?? agent.spec.provider;
    const stamp = Date.now().toString(36);
    const tasks = toTaskSpecs(
      plan,
      providerId,
      this.#opts.config.defaultModel,
      (i) => `t-${stamp}-${i + 1}`,
    );

    this.proposePlan(tasks, 'orchestrator', plan.note);
    this.#safeTransition(agentId, 'COMPLETED', `proposed ${tasks.length} task(s)`);
    const session = this.#sessions.get(agentId);
    if (session) {
      await session.close().catch(() => undefined);
      this.#sessions.delete(agentId);
    }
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
      approvals: pendingApprovals(this.#world).map((a) => ({
        approvalId: a.approvalId,
        pluginId: a.pluginId,
        title: a.title,
        detail: a.detail,
        ...(a.outboundTo === undefined ? {} : { outboundTo: a.outboundTo }),
        requestedAt: a.requestedAt,
      })),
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
      ...(this.#opts.pluginDirs ? { searchPaths: this.#opts.pluginDirs } : {}),
    });
  }

  pluginList() {
    return { plugins: this.#registry.statuses() };
  }

  /** One-time VCS provisioning, for providers that need it (the Perforce pool). */
  async setupVcs(): Promise<{
    ok: boolean;
    steps: readonly { label: string; ok: boolean; detail: string }[];
  }> {
    if (!this.#vcs) {
      throw new EngineError(
        'vcs.missing',
        `no vcs plugin claimed ${this.#opts.projectDir}`,
        'Run `pied doctor --json` to see why.',
      );
    }
    if (!this.#vcs.provider.setup) {
      return {
        ok: true,
        steps: [
          { label: this.#vcs.id, ok: true, detail: 'this VCS needs no provisioning step' },
        ],
      };
    }
    const result = await this.#vcs.provider.setup();
    return { ok: result.ok, steps: result.steps.map((s) => ({ ...s })) };
  }

  /**
   * Extension-initiated outbound approval.
   *
   * The same rule as publishing, applied to anything an extension wants to send
   * off the machine: it parks here until a person decides. The decision is
   * recorded, so "who opened that merge request" has an answer.
   *
   * A shutdown while one is pending resolves it as denied — an approval that
   * nobody answered is not a yes.
   */
  async requestUserApproval(request: ApprovalRequest, pluginId = 'unknown'): Promise<boolean> {
    if (this.#stopped) return false;
    const approvalId = this.#newId();
    this.#emit({
      type: 'approval.requested',
      approvalId,
      pluginId,
      title: request.title,
      detail: request.detail,
      ...(request.outboundTo === undefined ? {} : { outboundTo: request.outboundTo }),
    });
    this.#logger.info('waiting on approval', { approvalId, pluginId, title: request.title });
    return new Promise<boolean>((resolve) => {
      this.#pendingApprovals.set(approvalId, resolve);
    });
  }

  resolveApproval(approvalId: string, decision: 'approve' | 'deny', origin: Origin): void {
    const record = this.#world.approvals.get(approvalId);
    if (!record) throw new EngineError('approval.unknown', `no approval ${approvalId}`);
    if (record.resolved) {
      throw new EngineError(
        'approval.settled',
        `approval ${approvalId} was already ${record.resolved.approved ? 'approved' : 'denied'}`,
      );
    }
    const approved = decision === 'approve';
    this.#emit({ type: 'approval.resolved', approvalId, origin, approved });
    const resolve = this.#pendingApprovals.get(approvalId);
    this.#pendingApprovals.delete(approvalId);
    // A resolver can be missing after a daemon restart: the event is recorded
    // either way, but the extension that was waiting is gone.
    resolve?.(approved);
  }

  get world(): WorldState {
    return this.#world;
  }

  agentRecord(agentId: string): AgentRecord | undefined {
    return this.#world.agents.get(agentId);
  }

  async shutdown(): Promise<void> {
    // Set this first: closing a session ends its event stream, and the pump
    // draining that stream may still try to record a final transition.
    this.#stopped = true;
    // An approval nobody answered is not a yes.
    for (const [, resolve] of this.#pendingApprovals) resolve(false);
    this.#pendingApprovals.clear();
    for (const [, session] of this.#sessions) await session.close().catch(() => undefined);
    this.#sessions.clear();
    await this.#registry.dispose();
  }
}
