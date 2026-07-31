import type { DoctorCheck } from './doctor.js';

/**
 * What a provider can do. The core is written against the WEAKEST provider;
 * richer ones opt in through these flags. Never branch on the provider id in
 * core code — branch on a capability.
 */
export interface AgentCapabilities {
  /** Can surface a question to the user while a turn is still running. */
  readonly midRunQuestions: boolean;
  /** Exposes a pre-tool-execution approval hook. */
  readonly toolApproval: boolean;
  /** Can re-attach to a prior session by provider session id. */
  readonly resume: boolean;
  /** Can stop an in-flight turn. */
  readonly interrupt: boolean;
  /** Can accept extra input while a turn is running. */
  readonly steer: boolean;
  /**
   * How the provider enforces the publish guard (layer 2 of 3).
   *  - `native`  : the provider has a real pre-execution hook we configure.
   *  - `sandbox` : the provider blocks it via a sandbox mode we verified BLOCKS
   *                NETWORK EGRESS. Do not use this value on a filesystem-only
   *                sandbox — `git push` is a network action.
   *  - `none`    : no provider-side enforcement; only layer 3 protects publish.
   *
   * This value is shown to the user. It must describe measured behavior, not
   * expected behavior.
   */
  readonly guard: 'native' | 'sandbox' | 'none';
}

/** Layer-2 policy the core asks a provider to enforce inside its own session. */
export interface GuardPolicy {
  /** Absolute path the agent is confined to. */
  readonly workspaceRoot: string;
  /** Regex sources matched against whole shell command strings. */
  readonly deniedCommandPatterns: readonly string[];
  /** Reject file writes resolving outside `workspaceRoot`. */
  readonly denyWritesOutsideWorkspace: boolean;
}

export interface AgentSpec {
  /** Pied's own agent id. Not the provider's session id. */
  readonly agentId: string;
  /** The instruction for this worker. */
  readonly task: string;
  /** Absolute workspace root. The agent's cwd. */
  readonly cwd: string;
  readonly model?: string;
  readonly guard: GuardPolicy;
  /** Present when re-attaching after a daemon restart. */
  readonly resume?: { readonly providerSessionId: string };
  /** Shell command that verifies the change, re-run after a rebase. */
  readonly validateCommand?: string;
}

export interface Usage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
}

export type UserResponse =
  | { readonly type: 'answer'; readonly text: string }
  | { readonly type: 'approve' }
  | { readonly type: 'deny'; readonly message?: string };

export type AgentEvent =
  /**
   * Emitted as soon as the provider's own session id is known. The core
   * persists it so a daemon restart can re-attach; without it the agent is
   * unrecoverable and goes to ORPHANED. Emit this as early as possible.
   */
  | { readonly kind: 'session'; readonly providerSessionId: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking'; readonly text: string }
  | {
      readonly kind: 'tool';
      readonly name: string;
      readonly input: unknown;
      readonly status: 'start' | 'ok' | 'error';
    }
  /** A question for the user. Resolve with `respond(requestId, {type:'answer'})`. */
  | {
      readonly kind: 'ask';
      readonly requestId: string;
      readonly question: string;
      readonly options?: readonly string[];
    }
  /** A tool wants permission. Resolve with `respond(requestId, {type:'approve'|'deny'})`. */
  | {
      readonly kind: 'approve';
      readonly requestId: string;
      readonly tool: string;
      readonly input: unknown;
    }
  /**
   * The provider's own guard refused a publish verb. Emit this instead of
   * swallowing the denial — seeing it in the log is how a user confirms the
   * gate is actually working rather than trusting that it is.
   */
  | { readonly kind: 'guardDenied'; readonly command: string; readonly pattern: string }
  | { readonly kind: 'done'; readonly usage?: Usage }
  | { readonly kind: 'error'; readonly message: string };

export interface AgentSession {
  readonly id: string;
  /** Single-consumer async stream. Ends after `done` or `error`. */
  readonly events: AsyncIterable<AgentEvent>;
  /** Add input to a running or idle session (steer / follow-up turn). */
  send(text: string): Promise<void>;
  /** Answer an `ask` or resolve an `approve`. */
  respond(requestId: string, response: UserResponse): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface ProbeResult {
  readonly available: boolean;
  readonly version?: string;
  readonly models: readonly string[];
  /** Rolled up verbatim into `pied doctor`. */
  readonly issues: readonly DoctorCheck[];
}

export interface AgentAdapter {
  readonly capabilities: AgentCapabilities;
  /** Must not throw. Report problems as `issues`, not exceptions. */
  probe(): Promise<ProbeResult>;
  start(spec: AgentSpec): Promise<AgentSession>;
}
