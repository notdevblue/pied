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
  /**
   * A turn ended, the session is still open, and nothing was asked.
   *
   * The conversational orchestrator rests here between turns. Not
   * BLOCKED_ON_USER, which every surface draws as a question waiting to be
   * answered — there is no requestId here and nothing to answer, so reusing it
   * would make the log claim a question exists. Not COMPLETED either: that is
   * terminal and holds no session, and the next thing the user says continues
   * this one.
   */
  | 'IDLE'
  | 'READY_FOR_REVIEW'
  | 'AWAITING_APPROVAL'
  | 'PUBLISHING'
  | 'PUBLISHED'
  | 'NEEDS_REBASE'
  | 'REVALIDATING'
  | 'ORPHANED'
  /**
   * Stopped on purpose, with its workspace lease held and its work intact.
   *
   * Distinct from ORPHANED even though both mean "no live session, lease still
   * held": ORPHANED says the session died and nobody chose that. Reusing it
   * here would make the log claim an accident happened. Distinct from
   * DISCARDED because nothing was given back, and from an interrupt, which
   * stops a turn and leaves the session running.
   *
   * Only a provider that can resume may be parked — `Engine.park` refuses
   * otherwise. Closing a session that cannot be re-attached would make a "come
   * back later" button into a one-way trip to ORPHANED.
   */
  | 'PARKED'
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
  'IDLE',
  'READY_FOR_REVIEW',
  'AWAITING_APPROVAL',
  'PUBLISHING',
  'PUBLISHED',
  'NEEDS_REBASE',
  'REVALIDATING',
  'ORPHANED',
  'PARKED',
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
    // A conversational orchestrator's turn ends here rather than in COMPLETED:
    // its session stays open for whatever the user says next.
    'IDLE',
    'READY_FOR_REVIEW',
    // A finished turn goes here first when the task named a `validateCommand`.
    // Reaching READY_FOR_REVIEW before the check ran would let a UI say "ready"
    // about work whose own build has not been tried yet.
    'REVALIDATING',
    'ORPHANED',
    'PARKED',
    'COMPLETED',
    'FAILED',
    'DISCARDED',
  ],
  BLOCKED_ON_USER: [
    'RUNNING',
    'IDLE',
    'READY_FOR_REVIEW',
    'ORPHANED',
    'PARKED',
    'COMPLETED',
    'FAILED',
    'DISCARDED',
  ],
  // A question can still arrive here: the user's next message starts a turn, and
  // BLOCKED_ON_USER is where that turn goes if the orchestrator asks something.
  // COMPLETED is how a conversation ends — `/new` closes this one and opens
  // another rather than leaving two sessions answering the same person.
  IDLE: ['RUNNING', 'BLOCKED_ON_USER', 'ORPHANED', 'COMPLETED', 'FAILED', 'DISCARDED'],
  READY_FOR_REVIEW: [
    'AWAITING_APPROVAL',
    // The core runs `validateCommand` from here before anything reaches review.
    // Same activity the rebase path uses this state for — proving the change
    // still holds — so it is the same state rather than a new one.
    'REVALIDATING',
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
  // Back to RUNNING when the core hands a failing check to the agent to fix.
  REVALIDATING: [
    'READY_FOR_REVIEW',
    'RUNNING',
    'BLOCKED_ON_USER',
    'ORPHANED',
    'PARKED',
    'FAILED',
    'DISCARDED',
  ],
  // Resuming re-attaches to the provider session; failing that is the same
  // situation a daemon restart produces, so it lands in the same place.
  PARKED: ['RUNNING', 'ORPHANED', 'DISCARDED'],
  // An orphan can be revived by re-attaching a fresh agent, or thrown away.
  // It can never jump straight to publishing — its work has to be re-reviewed.
  //
  // NEEDS_REBASE is here because an orphan is exactly what that state assumes: a
  // tree on disk with nothing running against it. `findStaleAgents` has always
  // returned orphans — their workspace is still leased and still stale — and the
  // hop was being *skipped*, not declined, so the sync ran with nothing in the
  // log saying the tree was about to move.
  ORPHANED: ['RUNNING', 'READY_FOR_REVIEW', 'NEEDS_REBASE', 'DISCARDED'],
  COMPLETED: [],
  DISCARDED: [],
  FAILED: ['DISCARDED'],
};

/**
 * States a surface may offer "park" from.
 *
 * Narrower than `ALLOWED_TRANSITIONS[…]` includes PARKED, and deliberately so:
 * the transition table says what the engine will accept, this says what is
 * worth putting a button on. Shared rather than duplicated per surface — the
 * browser and the terminal drive one daemon, and a button that exists in one
 * and not the other is how an observer becomes a different product.
 *
 * IDLE is absent on purpose. Park means "the lease is held and the work is
 * intact"; the only agent that rests in IDLE is the orchestrator, which has no
 * workspace and no work on disk, so there is nothing for a park to preserve.
 */
export const PARKABLE: readonly AgentState[] = ['RUNNING', 'BLOCKED_ON_USER', 'REVALIDATING'];

/**
 * States where an agent still means to publish, and so can be made stale by
 * somebody else publishing first.
 *
 * Membership, not permission — and the difference is load-bearing. The projection
 * records `staleBasis` for everything here, because "the base moved under you" is
 * true of all of them. Whether the core also *moves the tree* is a second
 * question and `ALLOWED_TRANSITIONS` is what answers it: `findStaleAgents`
 * intersects this list with the states that can legally reach NEEDS_REBASE.
 *
 * That used to be one test, and four of the six states below could not reach
 * NEEDS_REBASE at all — so the core started a sync on agents the state machine
 * refused to move. `#safeTransition` skipped the hop in silence and `#rebase` went
 * ahead regardless, which left the tree rewritten with nothing in the log saying it
 * was going to be, and `staleBasis.synced` advancing against a state that never
 * existed. ORPHANED has since been given the edge it should always have had — no
 * session, work on disk, which is what NEEDS_REBASE means. The other three have
 * not, and that is the decision rather than the omission.
 *
 * Recording deliberately stays wider than acting. A RUNNING agent is behind and
 * has to say so on the approval card its turn ends at — but its tree is being
 * written by a live session, and syncing under one means a rebase mid-edit and a
 * sentence dropped into the middle of a turn, which is the thing
 * `agent.messageQueued` exists to avoid. Its turn ends in `#validate` either way,
 * so the check the sync would have asked for runs regardless.
 *
 * PARKED is absent, and that is a known hole rather than a decision: a parked
 * agent holds its lease and still means to publish, but a sync would happen with
 * no session to re-validate it, so it is left out of both.
 */
export const STALE_ABLE: readonly AgentState[] = [
  'RUNNING',
  'BLOCKED_ON_USER',
  'READY_FOR_REVIEW',
  'AWAITING_APPROVAL',
  'REVALIDATING',
  'ORPHANED',
];

export function canTransition(from: AgentState, to: AgentState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * One glyph per state, and which tone it belongs to.
 *
 * Here rather than in the terminal because both surfaces draw it now. The browser
 * used to render a coloured dot, so the same state had two appearances and
 * neither could be checked against the other — and a dot cannot say which of `?`
 * and `!` it is standing in for.
 *
 * `StateTone` is the semantic category; each surface maps it to its own colour.
 * Distinct from a feed entry's `Tone`, which answers a different question about a
 * different thing (how a line of history reads, not what an agent is doing).
 */
export type StateTone = 'working' | 'needsYou' | 'ok' | 'bad' | 'muted';

export const STATE_LOOK: Readonly<Record<AgentState, { glyph: string; tone: StateTone }>> = {
  PLAN_PROPOSED: { glyph: '·', tone: 'muted' },
  PROVISIONING: { glyph: '⋯', tone: 'working' },
  RUNNING: { glyph: '✱', tone: 'working' },
  BLOCKED_ON_USER: { glyph: '?', tone: 'needsYou' },
  // Muted, and not `needsYou`: the conversation is waiting, but it is not
  // waiting on an answer to anything. Drawing it like a question would put a
  // prompt on screen that nothing can be typed into.
  IDLE: { glyph: '·', tone: 'muted' },
  READY_FOR_REVIEW: { glyph: '◍', tone: 'working' },
  AWAITING_APPROVAL: { glyph: '!', tone: 'needsYou' },
  PUBLISHING: { glyph: '↑', tone: 'working' },
  PUBLISHED: { glyph: '✓', tone: 'ok' },
  NEEDS_REBASE: { glyph: '⇄', tone: 'working' },
  REVALIDATING: { glyph: '⟳', tone: 'working' },
  ORPHANED: { glyph: '⚑', tone: 'needsYou' },
  // Muted, not attention: parked is the one stopped state that is stopped
  // because someone said so. Colouring it like an orphan would nag about a
  // decision the user has already made.
  PARKED: { glyph: '⏸', tone: 'muted' },
  COMPLETED: { glyph: '✓', tone: 'muted' },
  DISCARDED: { glyph: '✗', tone: 'muted' },
  FAILED: { glyph: '✗', tone: 'bad' },
};
