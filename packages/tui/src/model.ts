import type { AgentSnapshot, DomainEvent, RenderedLine, StoredEvent } from '@pied/shared';
import { clip, renderEvent, short } from '@pied/shared';

/**
 * The measuring done before anything is drawn.
 *
 * Every scrolling pane here slices a pre-wrapped array, so the number of lines
 * has to be known outside the renderer. Wrapping at paint time would make each
 * scroll calculation off by however much the renderer decided to fold, and ink
 * answers an overflowing box by silently dropping its top line rather than
 * throwing — which is exactly how the last two layout bugs hid.
 */

export function eventsForAgent(
  events: readonly StoredEvent<DomainEvent>[],
  agentId: string,
): StoredEvent<DomainEvent>[] {
  return events.filter((e) => 'agentId' in e.event && e.event.agentId === agentId);
}

export function wrap(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (paragraph.length <= width) {
      out.push(paragraph);
      continue;
    }
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (line.length === 0) {
        line = word;
      } else if (line.length + 1 + word.length <= width) {
        line = `${line} ${word}`;
      } else {
        out.push(line);
        line = word;
      }
      // A single token longer than the pane (a path, a hash) still has to break.
      while (line.length > width) {
        out.push(line.slice(0, width));
        line = line.slice(width);
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * One line for "what is this one doing".
 *
 * A state name answers a different question. Four agents all reading `RUNNING`
 * tell you nothing about which is stuck on a test and which is halfway through a
 * file, and that is the question you have when you open a list of them.
 *
 * Newest fact wins, with one exception in front: a pending request outranks
 * everything, because it is the only entry on the list that is not going to move
 * until you do something. Thinking blocks are skipped — they are drill-in
 * material, and a half-formed sentence is a worse summary than the tool call
 * before it.
 */
export function agentSummary(
  events: readonly StoredEvent<DomainEvent>[],
  agent: AgentSnapshot,
): string {
  const first = agent.pending[0];
  if (first) {
    return first.kind === 'ask'
      ? `waiting on you — ${clip(first.text, 200)}`
      : `waiting on you — permission: ${clip(first.text, 200)}`;
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!.event;
    if (!('agentId' in e) || e.agentId !== agent.agentId) continue;
    switch (e.type) {
      case 'agent.tool':
        // A tool that has not reported back is what it is doing *now*; one that
        // has is the last thing it did, and saying which is which matters when
        // the difference is a build that hung.
        return e.status === 'start'
          ? `running ${e.name} ${short(e.input)}`
          : `last ran ${e.name}`;
      case 'agent.validated':
        return e.phase === 'start'
          ? `verifying: ${e.command}`
          : `${e.command} ${e.phase === 'ok' ? 'passed' : 'did not pass'}`;
      case 'workspace.setup':
        if (e.phase === 'start') return `preparing its workspace: ${e.command}`;
        continue;
      case 'agent.output':
        if (e.stream === 'thinking') continue;
        return clip(e.text, 300);
      case 'agent.messageQueued':
        return `you said: ${clip(e.text, 200)}`;
      default:
        continue;
    }
  }
  return 'nothing yet';
}

/** An agent's whole history, tool calls included. Used by the drill-in only. */
export function transcriptLines(
  events: readonly StoredEvent<DomainEvent>[],
  width: number,
): RenderedLine[] {
  const out: RenderedLine[] = [];
  for (const stored of events) {
    const line = renderEvent(stored);
    if (!line) continue;
    for (const text of wrap(line.text, width)) out.push({ category: line.category, text });
  }
  return out;
}

/** `scroll` counts display lines above the bottom; 0 means following the tail. */
export function visibleSlice<T>(lines: readonly T[], height: number, scroll: number): readonly T[] {
  const end = Math.max(0, lines.length - scroll);
  return lines.slice(Math.max(0, end - height), end);
}

/**
 * Stands in for the caret while text is wrapped.
 *
 * It has to go into the string *before* wrapping so it occupies a column and
 * lands on the right line; splicing it in afterwards puts it wherever the wrap
 * happened to fall. A NUL, because a user cannot type one.
 */
export const CARET = String.fromCharCode(0);

/** Trim to width with an ellipsis, so one long line cannot widen a pane. */
export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  return width <= 1 ? text.slice(0, width) : `${text.slice(0, width - 1)}…`;
}
