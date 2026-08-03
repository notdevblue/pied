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
import { applyRules, type RuleVerdict } from './autoallow.js';
import { SCREEN_SCHEMA, readVerdict, screenPrompt, type ScreenVerdict } from './screen.js';
import { REVIEW_SCHEMA, clipDiff, readReview, reviewPrompt } from './review.js';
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
  const parts = [spec.instruction, CWD_NOTE];
  if (spec.validateCommand !== undefined) {
    parts.push(
      `This project's check is \`${spec.validateCommand}\`. Pied runs it for you when your turn ` +
        `ends, in this workspace, and your work does not reach review until it passes — so there ` +
        `is no benefit to running the whole thing yourself, and a real cost: several agents ` +
        `running it at once is slow enough to make it fail for reasons that have nothing to do ` +
        `with any of them. While you work, check the part you changed (one test file, one ` +
        `package) rather than the lot. If the full check fails you will be told, with its output.`,
    );
  }
  return parts.join('\n\n');
}

/**
 * Told where it already is, and what it does not have to spell out.
 *
 * Both habits here are hedges an agent makes because it cannot see its own
 * environment, and both are expensive for the same reason. Every observed
 * worker wrapped commands as `cd "<workspace>" && …`, and most appended
 * `2>&1`. Neither does anything: the session's cwd *is* the workspace, and the
 * Bash tool already returns stderr — measured, both here and in a worker's own
 * transcript, on a failing command as well as a passing one.
 *
 * The cost is not cosmetic. A chained or redirected command is never eligible
 * for `agent.autoAllow` (see `autoallow.ts`, rule 2), so these two hedges alone
 * were enough to make a standing permission never fire once across a real run.
 * The fix belongs here rather than in the guard: relaxing rule 2 to admit `&&`
 * or `>` would trade the thing that makes the feature safe for the thing that
 * makes it convenient, and `npm run build > ~/.ssh/authorized_keys` is what
 * that trade costs.
 */
const CWD_NOTE =
  'Two things about this environment, so you do not have to hedge against them. ' +
  'You are already running inside your own workspace — it is this session\'s working ' +
  'directory and nothing else is using it, so run commands plainly ' +
  '(`npm run typecheck`) rather than prefixing them with `cd`. And the Bash tool ' +
  'already returns stderr along with stdout, on failure as well as success, so do ' +
  'not append `2>&1`. Plain commands are also the ones the user can pre-approve; ' +
  'chaining or redirecting one puts it back in front of a person.';

/**
 * What a resumed agent is told, instead of its original task.
 *
 * Re-sending the task would read as "start over" to a session that has already
 * done half of it. What the agent genuinely cannot know is that it was stopped
 * on purpose, that its last tool call was cut off rather than refused on the
 * merits, and that the workspace is therefore in whatever state that left.
 *
 * `CWD_NOTE` rides along because a resumed session is still a new session: it
 * inherits none of the previous one's context and will hedge exactly the same
 * way unless told not to.
 */
const RESUME_TASK =
  'You were paused by the user and your session was closed; you are now resumed. ' +
  'The task has not changed and nobody has rejected your work. Your last action may ' +
  'have been cut short, so check the state of the workspace before you rely on it, ' +
  `then carry on from where you left off.\n\n${CWD_NOTE}`;

/**
 * How long a screener gets before the question goes to a person anyway.
 *
 * It sits in front of a command the agent is waiting on, so the cost of
 * waiting is paid twice — once by the agent and once by whoever is watching.
 * A screener slower than this is not saving anyone anything.
 */
const SCREEN_TIMEOUT_MS = 20_000;

/**
 * How many times the core hands a failing validation back before stopping.
 *
 * Each one is a whole turn. An agent that cannot fix its own build twice is
 * not going to on the fourth attempt, and by then nobody is watching the tokens.
 */
const MAX_VALIDATION_RETRIES = 2;

/**
 * How long the reviewer gets. Longer than the screener's: it reads a whole
 * diff rather than one line, and nobody is blocked while it thinks — the work
 * is already validated and on its way to a person.
 */
const REVIEW_TIMEOUT_MS = 120_000;

const TIMED_OUT = Symbol('screen timed out');

function timeout(ms: number): Promise<typeof TIMED_OUT> {
  return new Promise((resolve) => {
    // Unref'd: a pending screener must not hold the process open at shutdown.
    setTimeout(() => resolve(TIMED_OUT), ms).unref?.();
  });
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
  /**
   * Core-initiated validation retries, per agent.
   *
   * In memory rather than folded from the log: it bounds one run's patience,
   * not the agent's history. A restart resetting it is the right answer — the
   * operator restarted for a reason, and a fresh session deserves a fresh try.
   */
  readonly #attempts = new Map<string, number>();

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
    // PARKED is deliberately absent: a restart must not undo a decision to
    // stop. A parked agent comes back when someone resumes it, not when the
    // daemon happens to start again.
    const revivable: AgentState[] = ['RUNNING', 'BLOCKED_ON_USER', 'REVALIDATING', 'PROVISIONING'];
    for (const agent of this.#world.agents.values()) {
      if (!revivable.includes(agent.state)) continue;
      await this.#reattach(
        agent,
        'daemon restarted; provider cannot resume',
        'the daemon restarted before this was decided',
      );
    }
  }

  /**
   * Put a live session back under an agent that has none.
   *
   * Shared by restart recovery and `resume`, because they are the same problem:
   * the log rebuilt the view, and a child process has to be started against the
   * provider's own session id to make it real again. Failure lands in ORPHANED
   * either way — the work is still on disk and still leased.
   */
  async #reattach(
    agent: AgentRecord,
    cannotResume: string,
    cancelReason: string,
    task?: string,
  ): Promise<boolean> {
    const adapter = this.#registry.provider(agent.spec.provider);
    // An orchestrator works in the project directory, so it needs no lease to
    // come back — only a resumable session.
    const cwd = agent.kind === 'orchestrator' ? this.#opts.projectDir : agent.workspaceRoot;
    const canResume =
      adapter?.capabilities.resume === true &&
      agent.providerSessionId !== undefined &&
      cwd !== undefined;

    if (!canResume) {
      this.#transition(agent.agentId, 'ORPHANED', cannotResume);
      return false;
    }

    try {
      const session = await adapter!.start({
        agentId: agent.agentId,
        task:
          task ??
          (agent.kind === 'orchestrator' ? agent.spec.instruction : workerTask(agent.spec)),
        cwd: cwd!,
        ...(agent.spec.model === undefined ? {} : { model: agent.spec.model }),
        guard:
          agent.kind === 'orchestrator' ? buildReadOnlyGuardPolicy(cwd!) : buildGuardPolicy(cwd!),
        ...(agent.kind === 'orchestrator' ? { outputSchema: PLAN_SCHEMA } : {}),
        resume: { providerSessionId: agent.providerSessionId! },
        ...(agent.spec.validateCommand === undefined
          ? {}
          : { validateCommand: agent.spec.validateCommand }),
      });
      this.#sessions.set(agent.agentId, session);
      // On a restart the state does not change, so #transition does not fire —
      // but the old session's questions died with it just the same, and
      // offering them again would be offering a dead requestId.
      this.#cancelPending(agent.agentId, cancelReason);
      void this.#pump(agent.agentId, session);
      this.#logger.info('re-attached agent', { agentId: agent.agentId });
      return true;
    } catch (err) {
      this.#transition(
        agent.agentId,
        'ORPHANED',
        `re-attach failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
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
    // PARKED belongs here with ORPHANED and the terminal states: all of them
    // hold no live session, so every requestId still on offer is dead. A parked
    // agent that kept advertising them would hand back a prompt that resolves
    // nothing.
    if (TERMINAL_STATES.includes(to) || to === 'ORPHANED' || to === 'PARKED') {
      this.#cancelPending(
        agentId,
        to === 'PARKED'
          ? 'the user paused this agent before deciding; ask again after it resumes'
          : `the agent ended as ${to} before anyone decided`,
      );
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
          case 'approve': {
            // Logged before the decision either way: the record of what was
            // asked is what makes a standing permission auditable afterwards.
            this.#emit({
              type: 'agent.approvalRequested',
              agentId,
              requestId: ev.requestId,
              tool: ev.tool,
              input: ev.input,
            });
            const verdict = this.#decide(agentId, ev.tool, ev.input);
            if (verdict.kind === 'allow') {
              await this.#autoRespond(agentId, ev.requestId, session, {
                autoAllowPattern: verdict.pattern,
              });
              break;
            }
            if (verdict.kind === 'undecided' && this.#opts.config.agent.screen.enabled) {
              const screened = await this.#screen(agentId, verdict.command);
              if (screened.allow) {
                await this.#autoRespond(agentId, ev.requestId, session, {
                  screenReason: screened.reason,
                });
                break;
              }
              // Recorded even when it refuses. "Why did this stop?" is the
              // question a screener creates, and the card cannot answer it.
              this.#logger.info('screener sent a command to the user', {
                agentId,
                command: verdict.command,
                reason: screened.reason,
              });
            }
            this.#safeTransition(agentId, 'BLOCKED_ON_USER');
            break;
          }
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

  /**
   * Whether anything but a person can answer this one.
   *
   * The guard policy comes from the agent's own workspace, so a rule is checked
   * against the same deny list the worker session runs under. An agent with no
   * workspace — the orchestrator — is never eligible: it is read-only and has
   * no Bash to approve in the first place.
   */
  #decide(agentId: string, tool: string, input: unknown): RuleVerdict {
    const root = this.#world.agents.get(agentId)?.workspaceRoot;
    if (root === undefined) return { kind: 'ask', why: 'this agent has no workspace' };
    return applyRules(tool, input, this.#opts.config.agent, buildGuardPolicy(root));
  }

  /**
   * A one-shot session that answers one question and stops.
   *
   * Every exit that is not an explicit `allow` is an `ask`, including the ones
   * that are nobody's fault: no provider, no structured output, a crash, a
   * session that never finishes. The session is closed in a `finally` — a
   * screener that hangs would otherwise leak a child process per prompt, which
   * on a busy agent is worse than the delay it was added to avoid.
   */
  async #screen(agentId: string, command: string): Promise<ScreenVerdict> {
    const agent = this.#world.agents.get(agentId);
    const root = agent?.workspaceRoot;
    if (!agent || root === undefined) return { allow: false, reason: 'no workspace to judge against' };

    const providerId = this.#opts.config.defaultProvider ?? agent.spec.provider;
    const adapter = this.#registry.provider(providerId);
    if (!adapter) return { allow: false, reason: `provider ${providerId} is not loaded` };
    if (!adapter.capabilities.structuredOutput) {
      return { allow: false, reason: `provider ${providerId} cannot return a structured verdict` };
    }

    const model = this.#opts.config.agent.screen.model;
    let session: AgentSession | undefined;
    try {
      session = await adapter.start({
        agentId: `screen-${this.#newId()}`,
        task: screenPrompt(command, root),
        // The project, read-only: the screener answers from the command string,
        // and pointing it at the worktree would invite it to go reading files
        // the worker just wrote.
        cwd: this.#opts.projectDir,
        guard: buildReadOnlyGuardPolicy(this.#opts.projectDir),
        outputSchema: SCREEN_SCHEMA,
        ...(model === undefined ? {} : { model }),
      });
      const answered = this.#firstStructuredOutput(session);
      const output = await Promise.race([answered, timeout(SCREEN_TIMEOUT_MS)]);
      if (output === TIMED_OUT) {
        return { allow: false, reason: `the screener did not answer within ${SCREEN_TIMEOUT_MS}ms` };
      }
      return readVerdict(output);
    } catch (err) {
      return { allow: false, reason: `the screener failed: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      await session?.close().catch(() => undefined);
    }
  }

  /**
   * Read the change once more before a person is asked to publish it.
   *
   * Every exit is silent. No provider, no structured output, an empty diff, a
   * timeout, an unreadable answer — the work goes to review unannotated,
   * exactly as it did before this existed. A second reader that cannot answer
   * must never become a reason nobody can publish, which is also why nothing
   * downstream branches on what it says.
   */
  async #review(agentId: string, ws: Workspace, spec: TaskSpec): Promise<void> {
    if (!this.#opts.config.agent.review.enabled || !this.#vcs) return;

    const providerId = this.#opts.config.defaultProvider ?? spec.provider;
    const adapter = this.#registry.provider(providerId);
    if (!adapter?.capabilities.structuredOutput) return;

    let session: AgentSession | undefined;
    try {
      const diff = await this.#vcs.provider.diff(ws);
      if (diff.trim().length === 0) return;

      const model = this.#opts.config.agent.review.model;
      session = await adapter.start({
        agentId: `review-${this.#newId()}`,
        task: reviewPrompt(spec.instruction, spec.validateCommand, clipDiff(diff)),
        // The project, read-only. It is handed the diff rather than sent to
        // find it, so it has no reason to go looking and less reach if the
        // diff talks it into trying.
        cwd: this.#opts.projectDir,
        guard: buildReadOnlyGuardPolicy(this.#opts.projectDir),
        outputSchema: REVIEW_SCHEMA,
        ...(model === undefined ? {} : { model }),
      });
      const output = await Promise.race([
        this.#firstStructuredOutput(session),
        timeout(REVIEW_TIMEOUT_MS),
      ]);
      if (output === TIMED_OUT) {
        this.#logger.warn('reviewer did not answer in time', { agentId });
        return;
      }
      const review = readReview(output);
      if (!review) return;
      this.#emit({
        type: 'agent.reviewed',
        agentId,
        summary: review.summary,
        findings: review.findings,
      });
    } catch (err) {
      this.#logger.warn('reviewer failed', {
        agentId,
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      await session?.close().catch(() => undefined);
    }
  }

  /**
   * Run validations one at a time, across every agent.
   *
   * A project's `validateCommand` is usually its whole test suite, and the core
   * runs one per agent as each turn ends. Four agents therefore meant four
   * concurrent suites, each already running its own files in parallel and
   * spawning real servers and terminals. Measured on this repository: four at
   * once, three pass, one fails — a different test each time, none of them
   * about the change being validated.
   *
   * That is the worst possible failure for this feature. A validation exists to
   * tell an agent whether its own work holds; a flaky answer hands it a failure
   * it did not cause, cannot reproduce, and burns both of its retries on.
   * Serialising costs wall-clock — the fourth agent waits for three suites —
   * and buys an answer that means something.
   *
   * Deliberately not configurable. "Let them overlap" is only safe if the
   * project's suite is concurrency-safe, which is not a thing Pied can check
   * and not a thing a user should have to be right about to get trustworthy
   * results.
   */
  #validating: Promise<unknown> = Promise.resolve();

  async #oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.#validating;
    let done = (): void => undefined;
    this.#validating = new Promise<void>((resolve) => {
      done = resolve;
    });
    // A previous validation that threw must not wedge the queue behind it.
    await before.catch(() => undefined);
    try {
      return await fn();
    } finally {
      done();
    }
  }

  /** The `done` payload, or nothing if the session ends without one. */
  async #firstStructuredOutput(session: AgentSession): Promise<unknown> {
    for await (const ev of session.events) {
      if (ev.kind === 'done') return ev.structuredOutput;
      if (ev.kind === 'error') throw new Error(ev.message);
    }
    return undefined;
  }

  /**
   * The one place a request is answered by anything other than a person.
   *
   * Single on purpose: `respondTool` and this have to end the same way, and the
   * ending is easy to get wrong — see the `RUNNING` transition below. A second
   * copy for a second kind of automatic decision would inherit the omission.
   */
  async #autoRespond(
    agentId: string,
    requestId: string,
    session: AgentSession,
    decidedBy: { autoAllowPattern?: string; screenReason?: string },
  ): Promise<void> {
    try {
      // Safe to await inside the pump: `respond` resolves the provider's stored
      // resolver and the event queue buffers, so nothing is waiting on this
      // loop to come back around.
      await session.respond(requestId, { type: 'approve' });
    } catch (err) {
      // A stale requestId means the session moved on without us. Fall back to
      // the human gate rather than losing the request.
      this.#logger.warn('auto-allow could not respond', {
        agentId,
        requestId,
        reason: err instanceof Error ? err.message : String(err),
      });
      this.#safeTransition(agentId, 'BLOCKED_ON_USER');
      return;
    }
    this.#emit({
      type: 'agent.responded',
      agentId,
      requestId,
      // No person decided this. The log should not imply one did — but it
      // should say which rule they wrote did.
      origin: 'system',
      response: { type: 'approve' },
      ...decidedBy,
    });
    // Same ending as `respondTool`, and for the same reason: a request has been
    // answered, so the agent is working again. Usually a no-op, since the state
    // was RUNNING before the request and #transition ignores from === to. It
    // matters after a restart, which leaves a recovered agent in
    // BLOCKED_ON_USER on purpose — without this the auto-allow path answers
    // every request and never restores RUNNING, so an agent editing files and
    // running tests reports itself as waiting on a person who has nothing to
    // answer.
    this.#safeTransition(agentId, 'RUNNING');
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

    const ws = await this.#workspaceFor(agentId);
    if (!ws || !this.#vcs) return;

    const changed = await this.#vcs.provider.changedFiles(ws);
    if (changed.length === 0) {
      // Nothing to publish, and nothing to validate either. Leaving it in
      // READY_FOR_REVIEW would read as "waiting on you" with nothing to wait for.
      this.#logger.info('agent finished with no changes', { agentId });
      this.#safeTransition(agentId, 'COMPLETED', 'finished with no file changes');
      return;
    }
    // Validation comes before READY_FOR_REVIEW, not after. The other order let
    // an agent sit in "ready" for as long as its own build took to fail.
    if (!(await this.#validate(agentId, ws, agent.spec))) return;
    this.#safeTransition(agentId, 'READY_FOR_REVIEW');
    await this.#review(agentId, ws, agent.spec);

    this.#emit({ type: 'publish.requested', agentId, changedFiles: [...changed] });
    this.#safeTransition(agentId, 'AWAITING_APPROVAL');
  }

  /**
   * Run the check again, on request.
   *
   * A verdict can be wrong about the change and right about the machine: a
   * flaky test, a busy disk, a port already taken. Without a way to ask again,
   * an agent that spent its retries on one of those carries "did not pass" for
   * good, and the only ways forward are believing a badge that is wrong or
   * throwing the work away. Observed on the first real dispatch — three of four
   * agents were failed by a test in a package none of them had touched.
   *
   * The retry budget is reset because a person asked. The two automatic
   * attempts exist to stop an agent looping on its own build; they are not a
   * quota on how often the truth may be checked.
   */
  async revalidate(agentId: string): Promise<{ ok: boolean; detail: string }> {
    const agent = this.#world.agents.get(agentId);
    if (!agent) throw new EngineError('agent.unknown', `no agent ${agentId}`);
    if (agent.spec.validateCommand === undefined) {
      throw new EngineError(
        'agent.noValidateCommand',
        `${agentId} was dispatched without a validate command, so there is nothing to re-run`,
        'Dispatch with --validate to give a task a check of its own.',
      );
    }
    const ws = await this.#workspaceFor(agentId);
    if (!ws) throw new EngineError('workspace.missing', `agent ${agentId} has no workspace`);

    this.#attempts.delete(agentId);
    const ok = await this.#validate(agentId, ws, agent.spec);
    // Carried the rest of the way, exactly as a finished turn is. Stopping at
    // READY_FOR_REVIEW made a passing `pied validate` need a second command to
    // mean anything, and left the work sitting one step short of the person it
    // was waiting for.
    if (ok && agent.state !== 'AWAITING_APPROVAL') {
      this.#safeTransition(agentId, 'READY_FOR_REVIEW');
      await this.requestPublish(agentId);
    }
    return {
      ok,
      detail: ok
        ? `${agent.spec.validateCommand} passed`
        : `${agent.spec.validateCommand} still does not pass`,
    };
  }

  /**
   * Run the task's `validateCommand` and decide whether the work may be
   * reviewed at all.
   *
   * It used to be a sentence in the worker's prompt and nothing more, which
   * made `--validate` read like a gate and behave like a suggestion. A worker
   * ran `npm run typecheck && npm test`, watched it fail twice, and wrote a
   * completion summary; the package it published does not compile. The core
   * has the workspace and the command, so the core runs it.
   *
   * A failure is handed back to the agent rather than to the user — it is the
   * one that can fix it, and this is the same move the rebase path already
   * makes. Bounded, because an agent that cannot fix its own build will not
   * fix it on the fourth try either, and each attempt is a full turn.
   *
   * Returns whether the work may proceed to review.
   */
  async #validate(agentId: string, ws: Workspace, spec: TaskSpec): Promise<boolean> {
    const command = spec.validateCommand;
    // No command is not a failure. It is unproven, which the snapshot says so
    // the reviewer knows which of the two they are looking at.
    if (command === undefined) return true;

    this.#safeTransition(agentId, 'REVALIDATING');
    this.#emit({ type: 'agent.validated', agentId, command, phase: 'start' });

    const startedAt = Date.now();
    const result = await this.#oneAtATime(() =>
      runShell(ws.root, command, this.#opts.config.workspace.setupTimeoutMs),
    );
    const durationMs = Date.now() - startedAt;

    if (result.code === 0 && !result.timedOut) {
      this.#emit({
        type: 'agent.validated',
        agentId,
        command,
        phase: 'ok',
        detail: `passed in ${Math.round(durationMs / 1000)}s`,
        durationMs,
      });
      this.#attempts.delete(agentId);
      return true;
    }

    const detail = result.timedOut
      ? `timed out after ${Math.round(durationMs / 1000)}s`
      : tail(result.stderr || result.stdout, 2000);
    this.#emit({ type: 'agent.validated', agentId, command, phase: 'failed', detail, durationMs });

    const attempt = (this.#attempts.get(agentId) ?? 0) + 1;
    this.#attempts.set(agentId, attempt);
    const session = this.#sessions.get(agentId);

    if (attempt <= MAX_VALIDATION_RETRIES && session) {
      try {
        await session.send(
          `\`${command}\` does not pass in this workspace. This is the project's own check and ` +
            `it was run for you after your turn, so the result below is what it actually did, ` +
            `not a prediction. Fix the cause and stop when it passes.\n\n${detail}`,
        );
        this.#safeTransition(agentId, 'RUNNING', `validation failed (attempt ${attempt})`);
        return false;
      } catch (err) {
        this.#logger.warn('could not hand the validation failure back', {
          agentId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Out of attempts, or no session left to tell. The work stays visible and
    // reviewable — it just does not get to call itself ready. A person can
    // still force it through with `pied diff` and an explicit publish request.
    this.#safeTransition(agentId, 'READY_FOR_REVIEW', 'validation failed');
    return false;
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

  /**
   * Stop an agent without giving anything back.
   *
   * The session is closed, so nothing is spending tokens or waiting on a prompt
   * nobody is going to answer; the workspace lease is kept, so the work is
   * exactly where it was. Refused outright when the provider cannot resume —
   * closing a session that can never be re-attached is a discard wearing a
   * friendlier name, and the user would only find out on the way back.
   */
  async park(agentId: string): Promise<void> {
    const agent = this.#world.agents.get(agentId);
    if (!agent) throw new EngineError('agent.unknown', `no agent ${agentId}`);

    const adapter = this.#registry.provider(agent.spec.provider);
    if (adapter?.capabilities.resume !== true) {
      throw new EngineError(
        'agent.noResume',
        `${agent.spec.provider} cannot resume a session, so ${agentId} could not be brought back`,
        'Use `pied interrupt` to stop the current turn and keep the session, or `pied discard` to give the workspace back.',
      );
    }
    if (agent.providerSessionId === undefined) {
      throw new EngineError(
        'agent.noSessionId',
        `agent ${agentId} has not reported a provider session id yet`,
        'Parking it now would leave nothing to re-attach to. Wait for it to start, or discard it.',
      );
    }

    const session = this.#sessions.get(agentId);
    if (session) {
      // Interrupt first: closing mid-turn is how a provider ends up with a
      // half-written tool call in the session it will later be asked to resume.
      await session.interrupt().catch(() => undefined);
      await session.close().catch(() => undefined);
      this.#sessions.delete(agentId);
    }
    this.#transition(agentId, 'PARKED', 'parked by the user');
  }

  /**
   * Pick a parked agent back up.
   *
   * The task text is deliberately not the original one. Re-sending it would
   * read as "start over" to a session that has already done half of it, and the
   * one thing the agent cannot know on its own is that time passed and its own
   * last turn was cut short.
   */
  async resume(agentId: string): Promise<void> {
    const agent = this.#world.agents.get(agentId);
    if (!agent) throw new EngineError('agent.unknown', `no agent ${agentId}`);
    if (agent.state !== 'PARKED') {
      throw new EngineError(
        'agent.notParked',
        `agent ${agentId} is ${agent.state}, not PARKED`,
        'Only a parked agent can be resumed.',
      );
    }

    // RUNNING *before* the re-attach, not after. `#reattach` starts the pump,
    // and a session that asks something immediately would try
    // PARKED -> BLOCKED_ON_USER — illegal, swallowed as a debug line, and then
    // overwritten by a RUNNING that arrives late. The agent would sit in RUNNING
    // holding a request it never advertised. Going the other way costs nothing:
    // a failed re-attach reports ORPHANED, and RUNNING -> ORPHANED is legal.
    this.#transition(agentId, 'RUNNING', 'resumed by the user');
    await this.#reattach(
      agent,
      'resume failed: provider cannot resume',
      'this agent was parked before the request was decided',
      RESUME_TASK,
    );
  }

  async discard(agentId: string): Promise<void> {
    const session = this.#sessions.get(agentId);
    if (session) {
      await session.close().catch(() => undefined);
      this.#sessions.delete(agentId);
    }
    const ws = await this.#workspaceFor(agentId);
    if (ws && this.#vcs) {
      await this.#vcs.provider.release(ws, 'discarded');
      this.#emit({ type: 'workspace.released', agentId, workspaceId: ws.id, reason: 'discarded' });
      this.#workspaces.delete(agentId);
    }
    this.#safeTransition(agentId, 'DISCARDED');
  }

  /**
   * The workspace an agent holds, whether or not this process provisioned it.
   *
   * `#workspaces` is filled in by the dispatch path and emptied by a restart,
   * while the lease itself is durable — the projection carries `workspaceRoot`
   * from the log. Reading only the map made the two disagree after a restart,
   * and the visible consequence was `discard` finding nothing to release: it
   * reported success, transitioned to DISCARDED, and left the worktree on disk
   * with no agent left to attribute it to. Parking makes park → restart →
   * discard an ordinary sequence rather than an exotic one, which is why this
   * is fixed here.
   *
   * `acquire` is keyed by task id and returns the workspace it already
   * provisioned for that task, so this re-takes the same lease rather than
   * opening a second one.
   */
  async #workspaceFor(agentId: string): Promise<Workspace | undefined> {
    const cached = this.#workspaces.get(agentId);
    if (cached) return cached;

    const agent = this.#world.agents.get(agentId);
    if (!agent || agent.workspaceRoot === undefined || !this.#vcs) return undefined;

    const ws = await this.#vcs.provider.acquire(agent.spec.taskId);
    this.#workspaces.set(agentId, ws);
    return ws;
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
    const ws = await this.#workspaceFor(agentId);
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
    const ws = await this.#workspaceFor(agentId);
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
    const ws = await this.#workspaceFor(agentId);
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
    const ws = await this.#workspaceFor(agentId);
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
