import type { DoctorReport } from '@pied/plugin-api';
import type { AgentKind, DomainEvent, Origin, StoredEvent, TaskSpec } from './events.js';
import type { AgentState } from './state.js';

/**
 * What landed while this agent was working, and that its own check never saw.
 *
 * `validation` answers "did the command exit zero"; it does not say which tree it
 * exited zero on. Two agents changed different files and were coupled through a
 * function's contract anyway — no file overlap, so nothing marked either stale,
 * both passed their own check on their own base, and both reached approval
 * looking verified. This is the fact that was missing at that moment.
 *
 * Two numbers rather than one, because "a sync has happened since" and "a check
 * has been run since that sync" are different, and only the pair is worth
 * approving on. A rebase with no live session to re-validate satisfies the first
 * alone, and a `pied validate` in an unsynced tree satisfies neither.
 *
 * Both fields are about order, and neither claims a tree contains anything. It
 * cannot, without a change to `WorkspaceProvider`: `syncLatest` reports conflicts
 * and nothing about whether the base moved, and under `vcs-git` it usually has
 * not — a publish pushes `pied/<task>` for a person to merge, so syncing onto the
 * base afterwards brings in none of it. Under `vcs-p4` a submit moves the depot
 * and the sync really does take it in. So an empty `staleBasis` means "checked
 * after the last sync", not "checked against what was published", and the gap
 * between those two closes when somebody merges.
 */
export interface StaleBasis {
  /** Agents whose publishes landed after this one's last passing check. */
  readonly publishedBy: readonly string[];
  /** How many of those landed before this workspace's last clean sync. */
  readonly synced: number;
}

export interface AgentSnapshot {
  readonly agentId: string;
  readonly planId: string;
  readonly spec: TaskSpec;
  readonly kind: AgentKind;
  readonly state: AgentState;
  readonly workspaceRoot?: string;
  readonly providerSessionId?: string;
  /** What the provider actually ran. `spec.model` is what was asked for. */
  readonly model?: string;
  readonly changedFiles: readonly string[];
  /**
   * What the core's own run of `validateCommand` found.
   *
   * Absent means unproven — either the task named no command, or none has run
   * yet. That is not the same as failed, and a reviewer has to be able to tell
   * them apart before approving a publish.
   */
  readonly validation?: { readonly ok: boolean; readonly command: string };
  /**
   * Absent when nothing has landed since this agent was last proven — which is
   * the ordinary case and the one that should not print anything.
   */
  readonly staleBasis?: StaleBasis;
  /**
   * What a second reader made of the change. Advisory, and absent when the
   * reviewer is off or could not answer — never a reason the work is stuck.
   */
  readonly review?: {
    readonly summary: string;
    readonly findings: readonly { readonly detail: string; readonly file?: string }[];
  };
  /** Unanswered questions / permission requests, oldest first. */
  readonly pending: readonly {
    readonly requestId: string;
    readonly kind: 'ask' | 'approve';
    readonly text: string;
    readonly options?: readonly string[];
  }[];
  /**
   * What the user said while a turn was running, not yet handed over.
   *
   * Shown rather than hidden: a message that will not be read for two minutes
   * looks exactly like one that was ignored, and the difference is the whole
   * reason it is durable.
   */
  readonly queued: readonly { readonly messageId: string; readonly text: string }[];
}

export interface PlanSnapshot {
  readonly planId: string;
  readonly origin: Origin;
  readonly tasks: readonly TaskSpec[];
  readonly status: 'proposed' | 'approved' | 'rejected';
  readonly note?: string;
}

/** An agent a stop would cut short: a live session, or the core mid-flight for it. */
export interface InterruptedAgent {
  readonly agentId: string;
  readonly title: string;
  readonly state: AgentState;
}

export interface PendingApproval {
  readonly approvalId: string;
  readonly pluginId: string;
  readonly title: string;
  readonly detail: string;
  readonly outboundTo?: string;
  readonly requestedAt: string;
}

export interface StatusSnapshot {
  readonly agents: readonly AgentSnapshot[];
  readonly plans: readonly PlanSnapshot[];
  /** Extension actions waiting on a person before anything leaves the machine. */
  readonly approvals: readonly PendingApproval[];
  /** null when no vcs plugin is active; nulls inside mean "unbounded". */
  readonly capacity: {
    readonly available: number | null;
    readonly total: number | null;
  } | null;
}

export type Command =
  /**
   * Say something to the orchestrator. It reads the project read-only and
   * proposes plans — it never dispatches. Approving a proposal is a separate,
   * human-gated command, which is why this one is safe to expose to MCP.
   *
   * One conversation, not one session per message. When a live orchestrator
   * already has this project, the text continues it: that is what makes a
   * follow-up ("no, split it by package") mean anything, and it is why there is
   * no second command for "reply to the orchestrator" — a fourth way to send a
   * sentence is a fourth thing that can drift between surfaces. A message that
   * arrives mid-turn waits for the turn to end rather than being dropped.
   *
   * `fresh` starts a new conversation instead, closing the current one. Without
   * it there would be no way back from a thread that has gone wrong except
   * discarding the agent by id, which is a worse thing to ask of a person who
   * just wants to start over.
   *
   * Named for what comes back, not for the act of asking: `ask` already means
   * the other direction everywhere else here — an agent asking the user a
   * question, answered with `agent.answer`.
   */
  | {
      readonly type: 'plan.request';
      readonly request: string;
      readonly model?: string;
      readonly fresh?: boolean;
    }
  | { readonly type: 'plan.propose'; readonly tasks: readonly TaskSpec[]; readonly note?: string }
  | { readonly type: 'plan.approve'; readonly planId: string }
  | { readonly type: 'plan.reject'; readonly planId: string; readonly reason?: string }
  | { readonly type: 'agent.dispatch'; readonly task: TaskSpec }
  | { readonly type: 'agent.answer'; readonly agentId: string; readonly requestId: string; readonly text: string }
  | {
      readonly type: 'agent.respondTool';
      readonly agentId: string;
      readonly requestId: string;
      readonly decision: 'approve' | 'deny';
      readonly message?: string;
    }
  | { readonly type: 'agent.interrupt'; readonly agentId: string }
  /**
   * Stop an agent and come back to it later.
   *
   * Not an interrupt, which ends a turn and leaves the session running, and not
   * a discard, which gives the workspace back. Park closes the session and
   * holds the lease, so the work survives and nothing is spending tokens while
   * nobody is watching.
   */
  | { readonly type: 'agent.park'; readonly agentId: string }
  | { readonly type: 'agent.resume'; readonly agentId: string }
  | { readonly type: 'agent.discard'; readonly agentId: string }
  /**
   * Run the task's `validateCommand` again.
   *
   * A verdict can be wrong about the change and right about the machine — a
   * flaky test, a busy disk, a port already taken. Without this, an agent that
   * spent its retries on one of those carries "did not pass" for good, and the
   * only ways forward are to believe a badge that is wrong or to throw the work
   * away.
   */
  | { readonly type: 'agent.validate'; readonly agentId: string }
  /**
   * Put one agent's workspace on the current base and have its check run again.
   *
   * The core does this by itself when a publish lands on a file another agent
   * touched. That test is a proxy — it answers "will the merge conflict", not "is
   * this proven against what is published" — and the two come apart exactly where
   * it matters: a change to a function and a change to its caller, in different
   * files, are coupled with nothing to intersect.
   *
   * The alternative was to rebase every unpublished agent on every publish, which
   * is the reading `ROADMAP.md` invited. It is refused: validations are
   * serialised, so a fan-out of five would spend 4+3+2+1 whole test suites, and on
   * the one case anybody has actually observed a combined build passed anyway — a
   * certain cost against an unproven benefit. So the fact is reported on the
   * approval surface and the runs are spent here, one at a time, where a person
   * suspects coupling. Same shape as `agent.validate`: it spends time, not
   * permission.
   */
  | { readonly type: 'agent.rebase'; readonly agentId: string }
  | { readonly type: 'publish.request'; readonly agentId: string }
  | { readonly type: 'publish.approve'; readonly agentId: string }
  | {
      readonly type: 'approval.resolve';
      readonly approvalId: string;
      readonly decision: 'approve' | 'deny';
    }
  | { readonly type: 'query.status' }
  | { readonly type: 'query.diff'; readonly agentId: string; readonly file?: string }
  | { readonly type: 'query.events'; readonly sinceSeq?: number }
  | { readonly type: 'doctor.run' }
  | { readonly type: 'plugin.list' }
  /**
   * Stop the process serving this project.
   *
   * It exists because a running daemon holds the configuration it booted with and
   * nothing can reach into it — so `pied config set` wrote a file that five
   * workspaces were then provisioned without, and the only honest fix `doctor`
   * could offer was prose telling a person to find the process and kill it. A
   * command is what lets an unattended setup loop close that gap itself.
   *
   * `force` is the decision, not a convenience. Without it this refuses while any
   * session is live or the core is mid-publish, naming what it would cost:
   * stopping ends every session, and each one loses the turn it was in. What it
   * does not cost is work — invariant 3 holds, every workspace lease survives,
   * and a restart re-attaches what the provider can resume and surfaces the rest
   * as ORPHANED.
   */
  | { readonly type: 'daemon.stop'; readonly force?: boolean }
  /**
   * One-time provisioning for a VCS that needs it — the Perforce pool's first
   * sync. Long-running and expensive, so it is never triggered as a side effect
   * of a dispatch.
   */
  | { readonly type: 'vcs.setup' };

export type CommandType = Command['type'];

export interface CommandResults {
  /** The orchestrator session, not a plan — the plan arrives later as an event. */
  'plan.request': { readonly agentId: string };
  'plan.propose': { readonly planId: string };
  'plan.approve': { readonly agentIds: readonly string[] };
  'plan.reject': { readonly planId: string };
  'agent.dispatch': { readonly agentId: string };
  'agent.answer': { readonly ok: true };
  'agent.respondTool': { readonly ok: true };
  'agent.interrupt': { readonly ok: true };
  'agent.park': { readonly ok: true };
  'agent.resume': { readonly ok: true };
  'agent.discard': { readonly ok: true };
  'agent.validate': { readonly ok: boolean; readonly detail: string };
  /** `ok` is about the sync — whether the tree reached the base, not the verdict. */
  'agent.rebase': { readonly ok: boolean; readonly detail: string };
  'publish.request': { readonly ok: true };
  'publish.approve': { readonly ok: boolean; readonly ref?: string; readonly detail: string };
  'approval.resolve': { readonly ok: true };
  'query.status': StatusSnapshot;
  'query.diff': { readonly diff: string };
  'query.events': { readonly events: readonly StoredEvent<DomainEvent>[] };
  'doctor.run': DoctorReport;
  /** What was cut short. Empty is the ordinary answer and the one a setup loop gets. */
  'daemon.stop': { readonly ok: true; readonly interrupted: readonly InterruptedAgent[] };
  'vcs.setup': {
    readonly ok: boolean;
    readonly steps: readonly { readonly label: string; readonly ok: boolean; readonly detail: string }[];
  };
  'plugin.list': {
    readonly plugins: readonly {
      readonly id: string;
      readonly kind: string;
      readonly displayName: string;
      readonly status: 'loaded' | 'failed';
      readonly reason?: string;
    }[];
  };
}

export interface CommandPolicy {
  /** Origins permitted unconditionally. */
  readonly origins: readonly Origin[];
  /**
   * A decision that belongs to a person. `mcp` is never permitted for these and
   * cannot be added through config — that restriction is what keeps
   * "publish only after a human approves" true even when an AI drives Pied.
   */
  readonly humanGate: boolean;
  /** Origins an operator may opt into via pied.config.json. Never for humanGate. */
  readonly configGated?: readonly Origin[];
}

const ALL: readonly Origin[] = ['web', 'cli', 'mcp', 'orchestrator', 'system'];

/**
 * The single source of truth for what each surface may do.
 *
 * Two commands are deliberately closed to MCP:
 *
 *   publish.approve — the invariant the whole design protects.
 *   plan.approve    — dispatching agents leases workspaces and spends tokens.
 *                     An external AI proposing work is fine; an external AI
 *                     unilaterally starting five agents is the same class of
 *                     bug as letting it push.
 *
 * agent.respondTool is also closed to MCP: answering a permission prompt is a
 * permission decision, not a question. MCP can still answer `agent.answer`
 * questions, which is what keeps an AI-driven session moving.
 */
export const COMMAND_POLICY: Readonly<Record<CommandType, CommandPolicy>> = {
  // The plan family reads top to bottom: anyone may ask for one or put one
  // forward, only a person may act on it.
  // Safe for MCP: the orchestrator can only produce a proposal, and the
  // proposal still has to clear plan.approve, which MCP cannot reach.
  'plan.request': { origins: ['web', 'cli', 'mcp'], humanGate: false },
  'plan.propose': { origins: ['web', 'cli', 'mcp', 'orchestrator'], humanGate: false },
  'plan.approve': { origins: ['web', 'cli'], humanGate: true },
  'plan.reject': { origins: ['web', 'cli'], humanGate: true },
  // Direct dispatch skips the proposal gate. Opt-in for MCP, off by default.
  'agent.dispatch': {
    origins: ['web', 'cli', 'orchestrator'],
    humanGate: false,
    configGated: ['mcp'],
  },
  'agent.answer': { origins: ['web', 'cli', 'mcp'], humanGate: false },
  'agent.respondTool': { origins: ['web', 'cli'], humanGate: true },
  'agent.interrupt': { origins: ['web', 'cli', 'mcp'], humanGate: false },
  // Closer to discard than to interrupt, and closed to MCP for the same reason:
  // park closes a session and holds a workspace lease until a person comes back
  // to it, and resume spends tokens the way a dispatch does. Interrupt remains
  // available to MCP for the "stop this turn" case.
  'agent.park': { origins: ['web', 'cli'], humanGate: false },
  'agent.resume': { origins: ['web', 'cli'], humanGate: false },
  'agent.discard': { origins: ['web', 'cli'], humanGate: true },
  // Not a human gate: it re-runs a command the task already named and changes
  // nothing but the verdict. It spends time, not permission.
  'agent.validate': { origins: ['web', 'cli'], humanGate: false },
  // Same row as `agent.validate`, for the same reason: it syncs a workspace the
  // core already syncs on its own and re-runs a command the task already named.
  // Nothing leaves the machine and no decision is made — the merge comes in, the
  // publish still waits for a person.
  'agent.rebase': { origins: ['web', 'cli'], humanGate: false },
  'publish.request': { origins: ['web', 'cli', 'orchestrator', 'system'], humanGate: false },
  'publish.approve': { origins: ['web', 'cli'], humanGate: true },
  // Same reasoning as publish: an extension's outbound action is irreversible,
  // so an AI must not be the one to green-light it.
  'approval.resolve': { origins: ['web', 'cli'], humanGate: true },
  'query.status': { origins: ALL, humanGate: false },
  'query.diff': { origins: ALL, humanGate: false },
  'query.events': { origins: ALL, humanGate: false },
  'doctor.run': { origins: ALL, humanGate: false },
  'plugin.list': { origins: ALL, humanGate: false },
  // Closed to MCP for the reason `agent.park` is, and it is the same reason at a
  // larger size: a stop ends every live session at once and each one loses the
  // turn it was in, which is the user's tokens and the user's working day. An
  // external AI may propose work and answer questions; deciding that five agents
  // stop now is neither.
  //
  // `humanGate: false` on purpose, matching park rather than discard. A gate here
  // marks the irreversible and the outward-facing — a publish, a discard, an
  // extension sending something off the machine — and a stop is none of those:
  // invariant 3 keeps every lease and a restart re-attaches what it can. There is
  // deliberately no `configGated` row: nothing about this should be reachable by
  // opting in, because the surface that would opt in is the one it is closed to.
  'daemon.stop': { origins: ['web', 'cli'], humanGate: false },
  // Provisioning can pull tens of gigabytes and take many minutes. That is a
  // decision about the user's disk and their working day, not an AI's.
  'vcs.setup': { origins: ['web', 'cli'], humanGate: true },
};

export const COMMAND_TYPES = Object.keys(COMMAND_POLICY) as readonly CommandType[];

export interface OriginGateConfig {
  /** Allow MCP to call `agent.dispatch` directly instead of only proposing. */
  readonly mcpAllowDirectDispatch?: boolean;
}

export function commandTypesFor(origin: Origin, cfg: OriginGateConfig = {}): readonly CommandType[] {
  return COMMAND_TYPES.filter((t) => isOriginAllowed(t, origin, cfg));
}

export function isOriginAllowed(
  type: CommandType,
  origin: Origin,
  cfg: OriginGateConfig = {},
): boolean {
  const policy = COMMAND_POLICY[type];
  if (policy.origins.includes(origin)) return true;
  if (policy.humanGate) return false;
  if (!policy.configGated?.includes(origin)) return false;
  if (origin === 'mcp' && type === 'agent.dispatch') return cfg.mcpAllowDirectDispatch === true;
  return false;
}
