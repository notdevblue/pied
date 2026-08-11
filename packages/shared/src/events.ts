import type { AgentState } from './state.js';

/** Where a command or event originated. Drives the MCP restriction policy. */
export type Origin = 'web' | 'cli' | 'mcp' | 'orchestrator' | 'system';

/**
 * A worker edits code in its own workspace. The orchestrator has no workspace,
 * reads the project read-only, and produces a plan for a human to approve.
 * Both are ordinary agent sessions — the kind only changes what finishing means.
 */
export type AgentKind = 'worker' | 'orchestrator';

export interface TaskSpec {
  readonly taskId: string;
  readonly title: string;
  readonly instruction: string;
  readonly provider: string;
  readonly model?: string;
  /** `low` … `max`, for providers that have a notion of it. */
  readonly effort?: string;
  /** Re-run after a rebase to prove the change still holds. */
  readonly validateCommand?: string;
  /** Best-effort prediction used for overlap warnings before any work starts. */
  readonly expectedFiles?: readonly string[];
}

/**
 * Append-only domain events. State is a fold over these — never mutate a row
 * and expect a replay to agree with it.
 */
export type DomainEvent =
  | { readonly type: 'daemon.started'; readonly version: string }
  | {
      readonly type: 'plan.proposed';
      readonly planId: string;
      readonly origin: Origin;
      readonly tasks: readonly TaskSpec[];
      readonly note?: string;
    }
  | { readonly type: 'plan.approved'; readonly planId: string; readonly origin: Origin }
  | {
      readonly type: 'plan.rejected';
      readonly planId: string;
      readonly origin: Origin;
      readonly reason?: string;
    }
  | {
      readonly type: 'agent.created';
      readonly agentId: string;
      readonly planId: string;
      readonly spec: TaskSpec;
      /** Defaults to 'worker' when absent, so old logs replay unchanged. */
      readonly kind?: AgentKind;
    }
  | {
      readonly type: 'agent.state';
      readonly agentId: string;
      readonly from: AgentState;
      readonly to: AgentState;
      readonly reason?: string;
    }
  /** Provider's own session id — the only thing that makes restart re-attach possible. */
  | {
      readonly type: 'agent.session';
      readonly agentId: string;
      readonly providerSessionId: string;
      /**
       * The model the provider actually resolved. `spec.model` is what was asked
       * for; this is what ran. Absent in logs written before providers reported it.
       */
      readonly model?: string;
    }
  | {
      readonly type: 'agent.output';
      readonly agentId: string;
      readonly stream: 'text' | 'thinking';
      readonly text: string;
    }
  | {
      readonly type: 'agent.tool';
      readonly agentId: string;
      readonly name: string;
      readonly input: unknown;
      readonly status: 'start' | 'ok' | 'error';
      /**
       * What the tool returned, truncated. Present on `ok` and `error`.
       *
       * Without it the log shows what an agent was asked to do and never what
       * happened, so a user watching an agent fail the same command four times
       * cannot see why — which defeats the point of watching.
       */
      readonly result?: string;
    }
  | {
      readonly type: 'agent.ask';
      readonly agentId: string;
      readonly requestId: string;
      readonly question: string;
      readonly options?: readonly string[];
    }
  | {
      readonly type: 'agent.approvalRequested';
      readonly agentId: string;
      readonly requestId: string;
      readonly tool: string;
      readonly input: unknown;
    }
  | {
      readonly type: 'agent.responded';
      readonly agentId: string;
      readonly requestId: string;
      readonly origin: Origin;
      readonly response:
        | { readonly type: 'answer'; readonly text: string }
        | { readonly type: 'approve' }
        | { readonly type: 'deny'; readonly message?: string };
      /**
       * Set when `agent.autoAllow` decided instead of a person, naming the
       * pattern that fired. Without it a `system` approval is indistinguishable
       * from the `system` denials the engine writes when a session dies, and
       * "what did my allow list actually let through" becomes unanswerable.
       */
      readonly autoAllowPattern?: string;
      /**
       * Set when the screener decided instead of a rule, carrying the reason it
       * gave. A screener creates a question a pattern does not — "why was this
       * one fine?" — and the answer has to survive in the log, because by the
       * time anyone asks, the session that produced it is gone.
       */
      readonly screenReason?: string;
    }
  | {
      /**
       * Something the user said to an agent outside a request/response pair.
       *
       * Written even when it is handed over immediately, so the log reads as the
       * conversation it was rather than as a gap between two agent turns. A
       * message sent while a turn is still running waits for the turn to end —
       * which is why this is durable rather than a field on an in-memory queue:
       * a restart between the two events must not swallow what the user typed.
       */
      readonly type: 'agent.messageQueued';
      readonly agentId: string;
      readonly messageId: string;
      readonly origin: Origin;
      readonly text: string;
    }
  | {
      /** The message reached the provider. Until then it is still owed. */
      readonly type: 'agent.messageDelivered';
      readonly agentId: string;
      readonly messageId: string;
    }
  | { readonly type: 'agent.error'; readonly agentId: string; readonly message: string }
  /** Layer-2 guard fired. Must be visible in the log — it is how a user confirms the gate works. */
  | {
      readonly type: 'guard.denied';
      readonly agentId: string;
      readonly command: string;
      readonly pattern: string;
    }
  | {
      readonly type: 'workspace.acquired';
      readonly agentId: string;
      readonly workspaceId: string;
      readonly root: string;
      readonly handle: Readonly<Record<string, string>>;
    }
  | {
      /**
       * The project's `workspace.setup` running in a fresh workspace. Recorded
       * because a dispatch that spends four minutes on `npm ci` with nothing in
       * the log reads as a hang.
       */
      readonly type: 'workspace.setup';
      readonly agentId: string;
      readonly command: string;
      readonly phase: 'start' | 'ok' | 'failed';
      /** Present on `ok` and `failed`. */
      readonly detail?: string;
      readonly durationMs?: number;
    }
  | {
      /**
       * The task's `validateCommand`, run by the core in the agent's workspace.
       *
       * Run here rather than trusted to the agent. It was only ever a sentence
       * in the worker's prompt, and a worker published a package that did not
       * compile: it ran the command, saw it fail, and wrote a completion
       * summary anyway. A report is a claim; this is the check.
       */
      readonly type: 'agent.validated';
      readonly agentId: string;
      readonly command: string;
      readonly phase: 'start' | 'ok' | 'failed';
      /** Present on `ok` and `failed`; the tail of the output on a failure. */
      readonly detail?: string;
      readonly durationMs?: number;
    }
  | {
      /**
       * A second reading of the change, before anyone is asked to publish it.
       *
       * Advisory by construction: no state depends on it, and no verdict here
       * stops the work or speeds it through. It exists because
       * `validateCommand` only answers "did the command exit zero" — an agent
       * shipped a package it never referenced from the root tsconfig, so the
       * build skipped it, the check passed, no `dist` was produced, and the
       * plugin could not have loaded.
       */
      readonly type: 'agent.reviewed';
      readonly agentId: string;
      readonly summary: string;
      readonly findings: readonly { readonly detail: string; readonly file?: string }[];
    }
  | {
      /**
       * A stale workspace taken up to the current base.
       *
       * The sync mutates the tree and used to leave no trace at all: the log read
       * NEEDS_REBASE -> REVALIDATING with nothing between them saying a merge had
       * happened, what came in, or that it had failed. It is also the only place
       * the fold can learn that a passing check is older than the tree it ran on —
       * "the build passes" and "the build passes against what is published" are
       * different claims, and only the second one is worth approving on.
       */
      readonly type: 'workspace.synced';
      readonly agentId: string;
      readonly workspaceId: string;
      /** Non-empty when the merge left work for a person; the tree is not on the base. */
      readonly conflicts?: readonly string[];
    }
  | {
      readonly type: 'workspace.released';
      readonly agentId: string;
      readonly workspaceId: string;
      readonly reason: 'published' | 'discarded';
    }
  | {
      readonly type: 'publish.requested';
      readonly agentId: string;
      readonly changedFiles: readonly string[];
    }
  /**
   * The human gate. `origin` is constrained to 'web' | 'cli' at the bus, and
   * there is no MCP tool that can produce this event.
   */
  | { readonly type: 'publish.approved'; readonly agentId: string; readonly origin: Origin }
  | {
      readonly type: 'publish.completed';
      readonly agentId: string;
      readonly ok: boolean;
      readonly ref?: string;
      readonly detail: string;
    }
  /**
   * An extension wants to do something irreversible and outward-facing —
   * open a merge request, post to a channel. Same rule as publishing: it waits
   * for a person. Recorded so the decision is attributable after the fact.
   */
  | {
      readonly type: 'approval.requested';
      readonly approvalId: string;
      readonly pluginId: string;
      readonly title: string;
      readonly detail: string;
      readonly outboundTo?: string;
    }
  | {
      readonly type: 'approval.resolved';
      readonly approvalId: string;
      readonly origin: Origin;
      readonly approved: boolean;
    }
  | {
      readonly type: 'plugin.loaded';
      readonly pluginId: string;
      readonly kind: string;
      readonly displayName: string;
    }
  | {
      readonly type: 'plugin.failed';
      readonly pluginId: string;
      readonly dir: string;
      readonly reason: string;
    };

export type DomainEventType = DomainEvent['type'];

export interface StoredEvent<E extends DomainEvent = DomainEvent> {
  readonly seq: number;
  /** ISO 8601. Assigned by the log, never by the caller. */
  readonly at: string;
  readonly event: E;
}
