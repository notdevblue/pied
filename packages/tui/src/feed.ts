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
        const orchestrator = (e.kind ?? 'worker') === 'orchestrator';
        out.push(
          orchestrator
            ? { kind: 'said', key, author: { kind: 'you' }, text: e.spec.instruction }
            : {
                kind: 'note',
                key,
                author: { kind: 'agent', id: e.agentId, label: agentLabel(e.spec) },
                text: 'dispatched',
                tone: 'plain',
              },
        );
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
      case 'agent.state': {
        const tone = NOTABLE[e.to];
        if (tone === undefined) break;
        out.push({
          kind: 'note',
          key,
          author: author(e.agentId),
          text: `${e.to.toLowerCase().replace(/_/g, ' ')}${e.reason ? ` — ${e.reason}` : ''}`,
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
  const live = snapshot.agents.filter(
    (a) => !['PUBLISHED', 'COMPLETED', 'DISCARDED', 'FAILED'].includes(a.state),
  ).length;
  const waiting =
    snapshot.approvals.length +
    snapshot.plans.filter((p) => p.status === 'proposed').length +
    snapshot.agents.reduce(
      (n, a) => n + a.pending.length + (a.state === 'AWAITING_APPROVAL' ? 1 : 0),
      0,
    );
  const parts = [`${live} running`];
  if (waiting > 0) parts.push(`${waiting} waiting on you`);
  return parts.join(' · ');
}
