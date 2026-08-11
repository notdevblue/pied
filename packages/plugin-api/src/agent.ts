import type { DoctorCheck } from './doctor.js';
import type { McpServerConfig, ToolDefinition, ToolHandler } from './extension.js';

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
   * Honours `AgentSpec.outputSchema`. A provider without this cannot host the
   * orchestrator, because the core would have no reliable way to read a plan
   * back out of prose.
   */
  readonly structuredOutput: boolean;
  /**
   * Honours `AgentSpec.tools` and `AgentSpec.mcpServers`. A provider without
   * this simply never sees extension-contributed capability — the session still
   * runs, it just has fewer tools.
   */
  readonly customTools: boolean;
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
  /**
   * Nothing may be modified at all — no writes, no edits, no shell.
   *
   * The orchestrator runs this way. It reads the project to decide how to split
   * work and has no workspace of its own, so a stray edit would land directly in
   * the user's checkout. Enforce it by refusing the mutating tools outright
   * rather than by pattern-matching their arguments.
   */
  readonly readOnly: boolean;
}

export interface AgentSpec {
  /** Pied's own agent id. Not the provider's session id. */
  readonly agentId: string;
  /** The instruction for this worker. */
  readonly task: string;
  /** Absolute workspace root. The agent's cwd. */
  readonly cwd: string;
  readonly model?: string;
  /**
   * How hard to think, when the provider has such a notion.
   *
   * Claude Code takes `--effort low|medium|high|xhigh|max`. A provider without
   * an equivalent ignores it rather than failing: this is a preference, not a
   * capability the caller can depend on.
   */
  readonly effort?: string;
  readonly guard: GuardPolicy;
  /** Present when re-attaching after a daemon restart. */
  readonly resume?: { readonly providerSessionId: string };
  /** Shell command that verifies the change, re-run after a rebase. */
  readonly validateCommand?: string;
  /**
   * JSON Schema the final answer must match. When set, the provider constrains
   * its last message and returns the parsed value on the `done` event.
   *
   * This is how the orchestrator returns a decomposition without needing a
   * provider-specific tool-calling API — a plain schema works on any provider
   * that can produce structured output, and the ones that cannot simply do not
   * advertise it.
   */
  readonly outputSchema?: Record<string, unknown>;
  /**
   * Tools the host implements, offered to the model alongside its built-in set.
   *
   * The model decides when to call them purely from `description` — nothing in
   * Pied routes to a tool, so a description that does not say *when* to reach
   * for it is a tool the model will not use.
   */
  readonly tools?: readonly HostTool[];
  /** External MCP servers to attach to this session. */
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
}

/** A tool implemented in the Pied process rather than by the provider. */
export interface HostTool {
  readonly definition: ToolDefinition;
  readonly run: ToolHandler;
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
   *
   * `model` is what the provider actually resolved, which is not always what the
   * spec asked for. A provider that defaults on the caller's behalf must report
   * it here, or nothing downstream can say what ran.
   */
  | {
      readonly kind: 'session';
      readonly providerSessionId: string;
      readonly model?: string;
    }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking'; readonly text: string }
  | {
      readonly kind: 'tool';
      readonly name: string;
      readonly input: unknown;
      readonly status: 'start' | 'ok' | 'error';
      /**
       * What the tool returned, on `ok` and `error`. Emit it — a log that shows
       * only what was attempted cannot explain why an agent is stuck, and the
       * user watching is the fallback when it is.
       */
      readonly result?: string;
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
  | {
      readonly kind: 'done';
      readonly usage?: Usage;
      /** Present when the spec set `outputSchema` and the provider honoured it. */
      readonly structuredOutput?: unknown;
    }
  | { readonly kind: 'error'; readonly message: string };

export interface AgentSession {
  readonly id: string;
  /**
   * Single-consumer async stream.
   *
   * `done` ends a *turn*, not the stream: a session that accepts `send` emits
   * one `done` per turn and stays open for the next. The stream ends when the
   * session does — after `close()`, or after an `error` it cannot continue from.
   * A provider must not emit a `done` it did not observe the model reach; the
   * core treats each one as a completed turn and acts on it.
   *
   * This said "ends after `done` or `error`" while `send` had already been
   * multi-turn for as long as post-validation retries have worked, so nothing
   * broke — but a conversational session makes the distinction load-bearing.
   */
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
