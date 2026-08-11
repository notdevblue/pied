import type { StaleBasis } from './commands.js';
import type { DomainEvent, StoredEvent, TaskSpec } from './events.js';

/**
 * One event, one line — shared by every surface that draws the log.
 *
 * This lives here rather than in the browser because the terminal draws the
 * same log. Two switches over `DomainEvent` would mean a new event type shows
 * up in one surface and silently vanishes from the other; `workspace.setup`
 * would have been exactly that.
 *
 * The category is semantic, not presentational. Web maps it to a CSS class,
 * the TUI maps it to a colour — neither mapping belongs in this file.
 */
export type LineCategory =
  | 'text'
  | 'thinking'
  | 'tool'
  | 'state'
  | 'ask'
  | 'answer'
  | 'denied'
  | 'error';

export interface RenderedLine {
  readonly category: LineCategory;
  readonly text: string;
}

/** null means "this event is not worth a line" — not an error. */
export function renderEvent(stored: StoredEvent<DomainEvent>): RenderedLine | null {
  const e = stored.event;
  switch (e.type) {
    case 'agent.output':
      return { category: e.stream === 'thinking' ? 'thinking' : 'text', text: e.text };
    case 'agent.tool':
      if (e.status === 'start') return { category: 'tool', text: `→ ${e.name} ${short(e.input)}` };
      // Results are what explain a stuck agent, so they are not collapsed to a
      // status dot. Errors keep more of the text than successes.
      return {
        category: e.status === 'error' ? 'error' : 'tool',
        text: `${e.status === 'error' ? '✗' : '·'} ${e.name} ${clip(e.result ?? '', e.status === 'error' ? 800 : 200)}`,
      };
    case 'agent.ask':
      return { category: 'ask', text: `? ${e.question}` };
    case 'agent.approvalRequested':
      return { category: 'ask', text: `? permission: ${e.tool}` };
    case 'agent.responded': {
      const what = e.response.type === 'answer' ? e.response.text : e.response.type;
      // "you:" has to be true. The engine answers on its own in two cases — a
      // standing permission fired, or a dying session had its questions
      // withdrawn — and labelling either as the user's decision would make the
      // one place you go to ask "what did my allow list let through" say the
      // wrong thing.
      if (e.origin === 'system') {
        return {
          category: 'answer',
          text:
            e.autoAllowPattern !== undefined
              ? `auto: ${what} — matched autoAllow "${e.autoAllowPattern}"`
              : e.screenReason !== undefined
                ? `auto: ${what} — screened: ${e.screenReason}`
                : `auto: ${what}${e.response.type === 'deny' && e.response.message ? ` — ${e.response.message}` : ''}`,
        };
      }
      return { category: 'answer', text: `you: ${what}` };
    }
    case 'agent.messageQueued':
      return { category: 'answer', text: `you: ${e.text}` };
    // Deliberately silent: the queued line already carries what was said, and
    // whether it has been handed over yet is in the snapshot rather than in
    // history. A second line per message would double the conversation.
    case 'agent.messageDelivered':
      return null;
    // Worth a line for the one reason the field exists: what ran is not always
    // what was asked for, and this is the only place it is stated.
    case 'agent.session':
      return e.model === undefined ? null : { category: 'state', text: `model ${e.model}` };
    case 'agent.state':
      return { category: 'state', text: `${e.from} → ${e.to}${e.reason ? ` (${e.reason})` : ''}` };
    case 'guard.denied':
      return { category: 'denied', text: `blocked: ${e.command}` };
    case 'agent.error':
      return { category: 'error', text: e.message };
    case 'publish.requested':
      return { category: 'state', text: `${e.changedFiles.length} file(s) ready for review` };
    case 'publish.approved':
      return { category: 'state', text: `you approved the publish (${e.origin})` };
    case 'publish.completed':
      return { category: e.ok ? 'state' : 'error', text: e.detail };
    case 'workspace.acquired':
      return { category: 'state', text: `workspace ${e.root}` };
    case 'workspace.synced':
      return e.conflicts && e.conflicts.length > 0
        ? { category: 'error', text: `sync left conflicts: ${e.conflicts.join(', ')}` }
        : { category: 'state', text: 'workspace synced onto the current base' };
    case 'agent.validated':
      // The core running the project's own check, not the agent reporting on
      // itself. Worth its own line for exactly that reason.
      switch (e.phase) {
        case 'start':
          return { category: 'tool', text: `→ verifying: ${e.command}` };
        case 'ok':
          return { category: 'state', text: `${e.command} ${e.detail ?? 'passed'}` };
        case 'failed':
          return { category: 'error', text: `${e.command} failed — ${e.detail ?? ''}` };
      }
      return null;
    case 'workspace.setup':
      // Without this a dispatch that spends minutes on `npm ci` looks hung.
      switch (e.phase) {
        case 'start':
          return { category: 'tool', text: `→ preparing workspace: ${e.command}` };
        case 'ok':
          return { category: 'state', text: `workspace ready (${e.detail ?? 'ok'})` };
        case 'failed':
          return { category: 'error', text: `workspace setup failed: ${e.detail ?? ''}` };
      }
      return null;
    default:
      return null;
  }
}

export function clip(s: string, max: number): string {
  const one = s.replace(/\s*\n\s*/g, ' ⏎ ').trim();
  return one.length > max ? `${one.slice(0, max - 3)}...` : one;
}

export function short(input: unknown): string {
  const s = typeof input === 'string' ? input : JSON.stringify(input);
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

/**
 * The qualifier on a verdict, in one sentence and in one place.
 *
 * Every surface draws it next to `validation`, so the wording is shared for the
 * reason `renderEvent` is: the browser and the terminal are observers of one
 * daemon, and a caveat that appears in one of them is a caveat the other reader
 * never gets. Callers add their own remedy — the CLI names `pied rebase`, the
 * cards put a button on it.
 *
 * Every clause here is about *order*, and never about what a tree contains. It
 * cannot be: under `vcs-git` a publish is a branch a person still merges, so a
 * sync onto the base afterwards brings in nothing, while under `vcs-p4` a submit
 * really does move the base. "Your check ran before this landed" holds in both.
 * "Your workspace has it" holds in one, and claiming it in the other would be the
 * same false comfort this sentence exists to take away.
 */
export function renderStaleBasis(b: StaleBasis): string {
  const n = b.publishedBy.length;
  const which = b.publishedBy.join(', ');
  const since =
    b.synced === 0
      ? 'no sync and no re-run since'
      : b.synced === n
        ? 'synced since, and nothing has been run on it after that'
        : `the last sync came after ${b.synced} of them, and nothing has been run since`;
  return `${n} publish(es) landed after that check ran (${which}); ${since}`;
}

/** The label a surface shows for an agent. `title` is allowed to be empty. */
export function agentLabel(spec: TaskSpec): string {
  return spec.title || spec.instruction.slice(0, 40);
}
