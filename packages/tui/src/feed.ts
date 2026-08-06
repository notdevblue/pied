import type {
  AgentSnapshot,
  DomainEvent,
  PendingApproval,
  PlanSnapshot,
  StatusSnapshot,
  StoredEvent,
  TaskSpec,
} from '@pied/shared';
import { agentLabel, clip } from '@pied/shared';

/**
 * A project's activity as one conversation.
 *
 * The first version of this screen was a dashboard: a rail of agents, a
 * transcript pane, and modal keys to move between them. It answered "what is
 * the state of everything" and answered nothing about what to do next, which is
 * the question you actually have when you open it.
 *
 * So the feed carries only what a person would say out loud — a request, a
 * proposal, a question, a refusal, a publish — and every tool call and thinking
 * block stays behind a drill-in. Four agents running at once stay legible
 * because most of what they do is not worth a line.
 */

/**
 * Who said it.
 *
 * A worker carries its task title rather than its id: ids are UUIDs, and eight
 * columns of `035c9e…` down the left of the screen names nothing. The id is on
 * the drill-in, which is where you would want to copy one from anyway.
 */
export type Author =
  | { readonly kind: 'you' }
  | { readonly kind: 'plan' }
  | { readonly kind: 'agent'; readonly id: string; readonly label: string };

export type Tone = 'plain' | 'attention' | 'ok' | 'bad';

/** History: already happened, nothing to do about it. */
export interface SaidEntry {
  readonly kind: 'said';
  readonly key: string;
  readonly author: Author;
  readonly text: string;
}
export interface NoteEntry {
  readonly kind: 'note';
  readonly key: string;
  readonly author: Author;
  readonly text: string;
  readonly tone: Tone;
}

/** Gates: nothing moves until a person acts, so these are always selectable. */
export interface QuestionEntry {
  readonly kind: 'question';
  readonly key: string;
  readonly author: Author;
  readonly agentId: string;
  readonly requestId: string;
  readonly text: string;
  readonly options: readonly string[];
}
export interface PermissionEntry {
  readonly kind: 'permission';
  readonly key: string;
  readonly author: Author;
  readonly agentId: string;
  readonly requestId: string;
  readonly detail: string;
}
export interface PlanEntry {
  readonly kind: 'plan';
  readonly key: string;
  readonly author: Author;
  readonly planId: string;
  readonly tasks: readonly TaskSpec[];
}
export interface PublishEntry {
  readonly kind: 'publish';
  readonly key: string;
  readonly author: Author;
  readonly agentId: string;
  readonly title: string;
  readonly files: readonly string[];
  /**
   * What the core's own run of the task's check found, if there was one.
   *
   * On the card because this is the moment it matters: approving is the one
   * irreversible thing here, and "the project's own build passes" and "nobody
   * ever tried" should not look the same at that moment.
   */
  readonly validation?: { readonly ok: boolean; readonly command: string };
  /** What a second reader flagged. Advisory — it never gates the card. */
  readonly findings: readonly string[];
}
export interface OutboundEntry {
  readonly kind: 'outbound';
  readonly key: string;
  readonly author: Author;
  readonly approvalId: string;
  readonly title: string;
  readonly detail: string;
  readonly outboundTo: string | undefined;
}

export type FeedEntry =
  | SaidEntry
  | NoteEntry
  | QuestionEntry
  | PermissionEntry
  | PlanEntry
  | PublishEntry
  | OutboundEntry;

export type Gate = QuestionEntry | PermissionEntry | PlanEntry | PublishEntry | OutboundEntry;

export function isGate(e: FeedEntry): e is Gate {
  return e.kind !== 'said' && e.kind !== 'note';
}

/** State changes worth a line. The rest is noise at this altitude. */
const NOTABLE: Partial<Record<string, Tone>> = {
  PUBLISHED: 'ok',
  COMPLETED: 'plain',
  FAILED: 'bad',
  ORPHANED: 'attention',
  NEEDS_REBASE: 'attention',
  DISCARDED: 'plain',
};

/**
 * Which of those are the task's *own* ending rather than a step in it.
 *
 * Only these get the result glyph. Orphaned and needs-rebase are still going, and
 * drawing either as an outcome would say the work is over when it is waiting for
 * someone. DISCARDED is out for a different reason: it is what a person decided
 * about the task, not what the task came back with — the same distinction PARKED
 * exists to keep away from ORPHANED.
 */
const OUTCOME = new Set(['PUBLISHED', 'COMPLETED', 'FAILED']);

/**
 * A dispatched agent, and its result under it.
 *
 * `⏺ Task(…)` / `⎿ …` is the shape Claude Code uses for a subagent, and it is
 * borrowed on purpose: it is the same relationship — something was called, it did
 * work out of sight, and one line came back. The old text was `dispatched` next
 * to the worker's own name, which said who but never that the orchestrator was
 * the one that called it.
 */
const CALL = '⏺';
const RESULT = '⎿';

export function buildFeed(
  snapshot: StatusSnapshot,
  events: readonly StoredEvent<DomainEvent>[],
): FeedEntry[] {
  const agents = new Map(snapshot.agents.map((a) => [a.agentId, a]));
  const author = (agentId: string): Author => {
    const a = agents.get(agentId);
    if (a?.kind === 'orchestrator') return { kind: 'plan' };
    return { kind: 'agent', id: agentId, label: a ? agentLabel(a.spec) : agentId };
  };

  const out: FeedEntry[] = [];
  for (const stored of events) {
    const e = stored.event;
    const key = `e${stored.seq}`;
    switch (e.type) {
      case 'agent.created': {
        // The orchestrator's instruction *is* what the user asked for, so it is
        // shown as theirs rather than as a task that was dispatched.
        if ((e.kind ?? 'worker') === 'orchestrator') {
          out.push({ kind: 'said', key, author: { kind: 'you' }, text: e.spec.instruction });
          break;
        }
        // Attributed to whoever's plan this came from. A `pied dispatch` is the
        // user calling a worker directly; anything the orchestrator proposed is
        // the orchestrator calling one, which is the thing the old line could
        // not say.
        const from = snapshot.plans.find((p) => p.planId === e.planId);
        out.push({
          kind: 'note',
          key,
          author: from?.origin === 'orchestrator' ? { kind: 'plan' } : { kind: 'you' },
          text: `${CALL} Task(${agentLabel(e.spec)})`,
          tone: 'plain',
        });
        break;
      }
      case 'agent.output':
        // Thinking is drill-in detail; only what it chose to say lands here.
        if (e.stream === 'thinking') break;
        out.push({ kind: 'said', key, author: author(e.agentId), text: e.text.trim() });
        break;
      case 'agent.responded':
        if (e.response.type !== 'answer') break;
        out.push({ kind: 'said', key, author: { kind: 'you' }, text: e.response.text });
        break;
      // A follow-up in a conversation. Drawn where it was said rather than where
      // it was delivered: the feed is what a person would have heard in the room,
      // and they said it when they said it. `agent.messageDelivered` adds nothing
      // a reader wants — the snapshot is where "not read yet" belongs.
      case 'agent.messageQueued':
        out.push({ kind: 'said', key, author: { kind: 'you' }, text: e.text });
        break;
      case 'agent.state': {
        const tone = NOTABLE[e.to];
        if (tone === undefined) break;
        const said = `${e.to.toLowerCase().replace(/_/g, ' ')}${e.reason ? ` — ${e.reason}` : ''}`;
        // A worker's outcome hangs off the call that started it. An
        // orchestrator's does not: nothing called it, so there is no call for a
        // result to belong to.
        const isWorker = agents.get(e.agentId)?.kind !== 'orchestrator';
        out.push({
          kind: 'note',
          key,
          author: author(e.agentId),
          text: isWorker && OUTCOME.has(e.to) ? `${RESULT} ${said}` : said,
          tone,
        });
        break;
      }
      case 'guard.denied':
        out.push({
          kind: 'note',
          key,
          author: author(e.agentId),
          text: `blocked: ${e.command}`,
          tone: 'attention',
        });
        break;
      case 'agent.error':
        out.push({ kind: 'note', key, author: author(e.agentId), text: e.message, tone: 'bad' });
        break;
      case 'workspace.setup':
        if (e.phase !== 'failed') break;
        out.push({
          kind: 'note',
          key,
          author: author(e.agentId),
          text: `workspace setup failed — ${clip(e.detail ?? '', 200)}`,
          tone: 'bad',
        });
        break;
      case 'publish.completed':
        out.push({
          kind: 'note',
          key,
          author: author(e.agentId),
          text: e.detail,
          tone: e.ok ? 'ok' : 'bad',
        });
        break;
      default:
        break;
    }
  }

  // Gates come from the snapshot, never from history: an answered question is
  // not a gate, and replaying one would put a dead card at the bottom.
  for (const a of snapshot.agents) out.push(...gatesForAgent(a));
  for (const p of snapshot.plans) {
    if (p.status === 'proposed') out.push(planGate(p));
  }
  for (const a of snapshot.approvals) out.push(outboundGate(a));
  return out;
}

function gatesForAgent(a: AgentSnapshot): Gate[] {
  const author: Author =
    a.kind === 'orchestrator'
      ? { kind: 'plan' }
      : { kind: 'agent', id: a.agentId, label: agentLabel(a.spec) };
  const gates: Gate[] = [];
  for (const p of a.pending) {
    gates.push(
      p.kind === 'ask'
        ? {
            kind: 'question',
            key: `q:${a.agentId}:${p.requestId}`,
            author,
            agentId: a.agentId,
            requestId: p.requestId,
            text: p.text,
            options: p.options ?? [],
          }
        : {
            kind: 'permission',
            key: `perm:${a.agentId}:${p.requestId}`,
            author,
            agentId: a.agentId,
            requestId: p.requestId,
            detail: describeTool(p.text),
          },
    );
  }
  if (a.state === 'AWAITING_APPROVAL') {
    gates.push({
      kind: 'publish',
      key: `pub:${a.agentId}`,
      author,
      agentId: a.agentId,
      title: agentLabel(a.spec),
      files: a.changedFiles,
      ...(a.validation === undefined ? {} : { validation: a.validation }),
      findings: (a.review?.findings ?? []).map((f) => (f.file ? `${f.file}: ${f.detail}` : f.detail)),
    });
  }
  return gates;
}

function planGate(p: PlanSnapshot): PlanEntry {
  return { kind: 'plan', key: `plan:${p.planId}`, author: { kind: 'plan' }, planId: p.planId, tasks: p.tasks };
}

function outboundGate(a: PendingApproval): OutboundEntry {
  return {
    kind: 'outbound',
    key: `out:${a.approvalId}`,
    author: { kind: 'agent', id: a.pluginId, label: a.pluginId },
    approvalId: a.approvalId,
    title: a.title,
    detail: a.detail,
    outboundTo: a.outboundTo,
  };
}

export function gates(feed: readonly FeedEntry[]): Gate[] {
  return feed.filter(isGate);
}

/**
 * Which gate the keyboard is aimed at.
 *
 * The oldest one, not the newest: gates queue, and answering them in the order
 * they arrived is the only order that does not strand one at the top forever.
 */
export function defaultGate(feed: readonly FeedEntry[]): string | undefined {
  return gates(feed)[0]?.key;
}

export function authorLabel(a: Author): string {
  return a.kind === 'you' ? 'you' : a.kind === 'plan' ? 'plan' : a.label;
}

/**
 * What a permission request is actually asking for.
 *
 * The projection stores it as the tool name plus `JSON.stringify(input)`, which
 * on a Bash call is a wall of escaped quotes and a timeout nobody is deciding
 * about. The decision is the command, so that is what the card shows; anything
 * unrecognised falls back to the raw text rather than hiding it.
 */
export function describeTool(text: string): string {
  const at = text.indexOf('{');
  if (at === -1) return clip(text, 200);
  const tool = text.slice(0, at).trim();
  try {
    const input = JSON.parse(text.slice(at)) as Record<string, unknown>;
    for (const field of ['command', 'file_path', 'path', 'pattern', 'url']) {
      const value = input[field];
      if (typeof value === 'string') return clip(`${tool} ${value}`, 200);
    }
  } catch {
    // Not JSON after all — show what we were given.
  }
  return clip(text, 200);
}

export function summarise(snapshot: StatusSnapshot): string {
  // IDLE is not running. The orchestrator rests there between turns and stays
  // there for as long as the conversation lives, so counting it would put a
  // permanent "1 running" on a project where nothing is happening.
  const live = snapshot.agents.filter(
    (a) => !['PUBLISHED', 'COMPLETED', 'DISCARDED', 'FAILED', 'IDLE'].includes(a.state),
  ).length;
  const waiting =
    snapshot.approvals.length +
    snapshot.plans.filter((p) => p.status === 'proposed').length +
    snapshot.agents.reduce(
      (n, a) => n + a.pending.length + (a.state === 'AWAITING_APPROVAL' ? 1 : 0),
      0,
    );
  // Said but not yet read. Without a count, a message typed mid-turn is
  // indistinguishable from one that was ignored.
  const queued = snapshot.agents.reduce((n, a) => n + a.queued.length, 0);
  const parts = [`${live} running`];
  if (queued > 0) parts.push(`${queued} queued`);
  if (waiting > 0) parts.push(`${waiting} waiting on you`);
  return parts.join(' · ');
}
