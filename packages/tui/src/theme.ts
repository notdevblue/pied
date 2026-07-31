import type { AgentState, LineCategory } from '@pied/shared';

/**
 * Category and state to terminal styling.
 *
 * The mirror image of the CSS in `web/src/styles.css`. `@pied/shared` decides
 * what an event *is*; each surface decides what that looks like.
 */

export interface Style {
  readonly color?: string;
  readonly dimColor?: boolean;
  readonly bold?: boolean;
  readonly italic?: boolean;
}

export const CATEGORY_STYLE: Readonly<Record<LineCategory, Style>> = {
  text: {},
  thinking: { dimColor: true, italic: true },
  tool: { color: 'cyan' },
  state: { dimColor: true },
  ask: { color: 'yellow' },
  answer: { color: 'green' },
  error: { color: 'red' },
  denied: { color: 'red', bold: true },
};

/**
 * Fourteen states collapse to three questions: does this want me, is it moving,
 * is it over. A rail that renders all fourteen distinctly says nothing.
 */
export type Tone = 'needsYou' | 'working' | 'ok' | 'bad' | 'muted';

export const TONE_STYLE: Readonly<Record<Tone, Style>> = {
  needsYou: { color: 'yellow', bold: true },
  working: { color: 'cyan' },
  ok: { color: 'green' },
  bad: { color: 'red' },
  muted: { dimColor: true },
};

export const STATE_LOOK: Readonly<Record<AgentState, { glyph: string; tone: Tone }>> = {
  PLAN_PROPOSED: { glyph: '·', tone: 'muted' },
  PROVISIONING: { glyph: '⋯', tone: 'working' },
  RUNNING: { glyph: '✱', tone: 'working' },
  BLOCKED_ON_USER: { glyph: '?', tone: 'needsYou' },
  READY_FOR_REVIEW: { glyph: '◍', tone: 'working' },
  AWAITING_APPROVAL: { glyph: '!', tone: 'needsYou' },
  PUBLISHING: { glyph: '↑', tone: 'working' },
  PUBLISHED: { glyph: '✓', tone: 'ok' },
  NEEDS_REBASE: { glyph: '⇄', tone: 'working' },
  REVALIDATING: { glyph: '⟳', tone: 'working' },
  ORPHANED: { glyph: '⚑', tone: 'needsYou' },
  COMPLETED: { glyph: '✓', tone: 'muted' },
  DISCARDED: { glyph: '✗', tone: 'muted' },
  FAILED: { glyph: '✗', tone: 'bad' },
};

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
