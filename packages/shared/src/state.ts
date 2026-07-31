/**
 * Agent lifecycle.
 *
 * Two transitions here are load-bearing and easy to lose in a refactor:
 *
 *  1. PUBLISHED on one agent pushes every overlapping agent to NEEDS_REBASE.
 *     Deciding a submit *order* is not enough — once A lands, B is stale and
 *     must sync, resolve, and re-run its validation before its own publish is
 *     meaningful.
 *
 *  2. ORPHANED exists because replaying the event log rebuilds the *view* of
 *     history, not a dead child process. On daemon restart an agent that was
 *     RUNNING or BLOCKED_ON_USER can only return to that state if its provider
 *     supports resume AND re-attach succeeds. Otherwise it lands here — visible,
 *     with its workspace lease still held so the work is recoverable.
 */
export type AgentState =
  | 'PLAN_PROPOSED'
  | 'PROVISIONING'
  | 'RUNNING'
  | 'BLOCKED_ON_USER'
  | 'READY_FOR_REVIEW'
  | 'AWAITING_APPROVAL'
  | 'PUBLISHING'
  | 'PUBLISHED'
  | 'NEEDS_REBASE'
  | 'REVALIDATING'
  | 'ORPHANED'
  /**
   * Finished with nothing to publish. Two things land here: the orchestrator,
   * which has no workspace at all, and a worker whose turn produced no file
   * changes. Both used to sit in READY_FOR_REVIEW forever, which read as "still
   * waiting on you" when there was nothing to wait for.
   */
  | 'COMPLETED'
  | 'DISCARDED'
  | 'FAILED';

export const AGENT_STATES: readonly AgentState[] = [
  'PLAN_PROPOSED',
  'PROVISIONING',
  'RUNNING',
  'BLOCKED_ON_USER',
  'READY_FOR_REVIEW',
  'AWAITING_APPROVAL',
  'PUBLISHING',
  'PUBLISHED',
  'NEEDS_REBASE',
  'REVALIDATING',
  'ORPHANED',
  'COMPLETED',
  'DISCARDED',
  'FAILED',
];

/** Terminal states hold no live session and accept no further agent events. */
export const TERMINAL_STATES: readonly AgentState[] = [
  'PUBLISHED',
  'COMPLETED',
  'DISCARDED',
  'FAILED',
];

export const ALLOWED_TRANSITIONS: Readonly<Record<AgentState, readonly AgentState[]>> = {
  PLAN_PROPOSED: ['PROVISIONING', 'DISCARDED'],
  PROVISIONING: ['RUNNING', 'FAILED', 'DISCARDED'],
  RUNNING: [
    'BLOCKED_ON_USER',
    'READY_FOR_REVIEW',
    'ORPHANED',
    'COMPLETED',
    'FAILED',
    'DISCARDED',
  ],
  BLOCKED_ON_USER: [
    'RUNNING',
    'READY_FOR_REVIEW',
    'ORPHANED',
    'COMPLETED',
    'FAILED',
    'DISCARDED',
  ],
  READY_FOR_REVIEW: [
    'AWAITING_APPROVAL',
    'RUNNING',
    'NEEDS_REBASE',
    'COMPLETED',
    'DISCARDED',
    'FAILED',
  ],
  AWAITING_APPROVAL: ['PUBLISHING', 'READY_FOR_REVIEW', 'NEEDS_REBASE', 'DISCARDED'],
  PUBLISHING: ['PUBLISHED', 'NEEDS_REBASE', 'FAILED'],
  PUBLISHED: [],
  NEEDS_REBASE: ['REVALIDATING', 'BLOCKED_ON_USER', 'DISCARDED', 'FAILED'],
  REVALIDATING: ['READY_FOR_REVIEW', 'BLOCKED_ON_USER', 'ORPHANED', 'FAILED', 'DISCARDED'],
  // An orphan can be revived by re-attaching a fresh agent, or thrown away.
  // It can never jump straight to publishing — its work has to be re-reviewed.
  ORPHANED: ['RUNNING', 'READY_FOR_REVIEW', 'DISCARDED'],
  COMPLETED: [],
  DISCARDED: [],
  FAILED: ['DISCARDED'],
};

export function canTransition(from: AgentState, to: AgentState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}
