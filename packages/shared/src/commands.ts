import type { DoctorReport } from '@pied/plugin-api';
import type { DomainEvent, Origin, StoredEvent, TaskSpec } from './events.js';
import type { AgentState } from './state.js';

export interface AgentSnapshot {
  readonly agentId: string;
  readonly planId: string;
  readonly spec: TaskSpec;
  readonly state: AgentState;
  readonly workspaceRoot?: string;
  readonly providerSessionId?: string;
  readonly changedFiles: readonly string[];
  /** Unanswered questions / permission requests, oldest first. */
  readonly pending: readonly {
    readonly requestId: string;
    readonly kind: 'ask' | 'approve';
    readonly text: string;
    readonly options?: readonly string[];
  }[];
}

export interface PlanSnapshot {
  readonly planId: string;
  readonly origin: Origin;
  readonly tasks: readonly TaskSpec[];
  readonly status: 'proposed' | 'approved' | 'rejected';
  readonly note?: string;
}

export interface StatusSnapshot {
  readonly agents: readonly AgentSnapshot[];
  readonly plans: readonly PlanSnapshot[];
  /** null when no vcs plugin is active; nulls inside mean "unbounded". */
  readonly capacity: {
    readonly available: number | null;
    readonly total: number | null;
  } | null;
}

export type Command =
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
  | { readonly type: 'agent.discard'; readonly agentId: string }
  | { readonly type: 'publish.request'; readonly agentId: string }
  | { readonly type: 'publish.approve'; readonly agentId: string }
  | { readonly type: 'query.status' }
  | { readonly type: 'query.diff'; readonly agentId: string; readonly file?: string }
  | { readonly type: 'query.events'; readonly sinceSeq?: number }
  | { readonly type: 'doctor.run' }
  | { readonly type: 'plugin.list' };

export type CommandType = Command['type'];

export interface CommandResults {
  'plan.propose': { readonly planId: string };
  'plan.approve': { readonly agentIds: readonly string[] };
  'plan.reject': { readonly planId: string };
  'agent.dispatch': { readonly agentId: string };
  'agent.answer': { readonly ok: true };
  'agent.respondTool': { readonly ok: true };
  'agent.interrupt': { readonly ok: true };
  'agent.discard': { readonly ok: true };
  'publish.request': { readonly ok: true };
  'publish.approve': { readonly ok: boolean; readonly ref?: string; readonly detail: string };
  'query.status': StatusSnapshot;
  'query.diff': { readonly diff: string };
  'query.events': { readonly events: readonly StoredEvent<DomainEvent>[] };
  'doctor.run': DoctorReport;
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
  'agent.discard': { origins: ['web', 'cli'], humanGate: true },
  'publish.request': { origins: ['web', 'cli', 'orchestrator', 'system'], humanGate: false },
  'publish.approve': { origins: ['web', 'cli'], humanGate: true },
  'query.status': { origins: ALL, humanGate: false },
  'query.diff': { origins: ALL, humanGate: false },
  'query.events': { origins: ALL, humanGate: false },
  'doctor.run': { origins: ALL, humanGate: false },
  'plugin.list': { origins: ALL, humanGate: false },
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
