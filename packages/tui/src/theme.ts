import type { AgentState, LineCategory } from '@pied/shared';

/**
 * Colour, in a place where we do not own the palette.
 *
 * Two rules come out of that:
 *
 * 1. **Text a person must read never sets a foreground colour.** The user
 *    already picked a foreground their terminal renders legibly; overriding it
 *    can only make things worse. So titles, questions, notices, meta lines and
 *    hints are drawn plain, and colour is an accent on top of that.
 * 2. **`dimColor` is banned outside the debug tier.** It emits SGR 2 (faint),
 *    which many terminals render at roughly half the foreground's intensity —
 *    that single attribute was most of what made this UI hard to read. What
 *    little needs to recede uses an explicit grey we measured instead.
 *
 * The accents are hex rather than the 16 ANSI names because a named colour is
 * whatever the user's theme says it is, and then no contrast claim can be made.
 * Measured against the worst-case background of each theme — #262626 for dark,
 * #ffffff for light — every accent below clears 7:1, and the muted grey clears
 * 6:1, which is the tier the debug output lives in.
 */

export type ThemeName = 'dark' | 'light';

export interface Palette {
  /** Waiting on a person. */
  readonly attention: string;
  readonly ok: string;
  readonly danger: string;
  /** Tool traces and in-flight work. */
  readonly accent: string;
  /** Rules, separators, and the debug tier. Never load-bearing text. */
  readonly muted: string;
}

/** Contrast ratios in the comments are against that theme's worst-case background. */
export const PALETTES: Readonly<Record<ThemeName, Palette>> = {
  dark: {
    attention: '#ffd479', // 10.8:1
    ok: '#7ee787', //        9.9:1
    danger: '#ff9492', //    7.1:1
    accent: '#79c0ff', //    7.8:1
    muted: '#9aa4b2', //     6.0:1
  },
  light: {
    attention: '#7a4d00', // 7.3:1
    ok: '#025e20', //        8.0:1
    danger: '#a4262c', //    7.3:1
    accent: '#0b4f9e', //    8.0:1
    muted: '#4a5260', //     7.9:1
  },
};

export interface Style {
  readonly color?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
}

/**
 * Category to style.
 *
 * `text` is deliberately empty — the model's own output is the thing most worth
 * reading, so it gets the terminal's foreground and nothing else.
 */
export function categoryStyle(p: Palette, c: LineCategory): Style {
  switch (c) {
    case 'text':
      return {};
    case 'thinking':
      return { color: p.muted, italic: true };
    case 'tool':
      return { color: p.accent };
    case 'state':
      return { color: p.muted };
    case 'ask':
      return { color: p.attention };
    case 'answer':
      return { color: p.ok };
    case 'error':
      return { color: p.danger };
    case 'denied':
      return { color: p.danger, bold: true };
  }
}

/**
 * Fourteen states collapse to three questions: does this want me, is it moving,
 * is it over. A rail that renders all fourteen distinctly says nothing.
 */
export type Tone = 'needsYou' | 'working' | 'ok' | 'bad' | 'muted';

export function toneStyle(p: Palette, tone: Tone): Style {
  switch (tone) {
    case 'needsYou':
      return { color: p.attention, bold: true };
    case 'working':
      return { color: p.accent };
    case 'ok':
      return { color: p.ok };
    case 'bad':
      return { color: p.danger };
    case 'muted':
      return { color: p.muted };
  }
}

export const STATE_LOOK: Readonly<Record<AgentState, { glyph: string; tone: Tone }>> = {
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

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Guess the theme when the user has not said.
 *
 * `COLORFGBG` is the only hint a terminal offers without an escape-sequence
 * round trip, and plenty of terminals never set it. Dark is the default because
 * getting it wrong on a dark terminal costs contrast, while getting it wrong on
 * a light one is unreadable — so guess toward the cheaper mistake.
 */
export function detectTheme(env: NodeJS.ProcessEnv = process.env): ThemeName {
  const fgbg = env['COLORFGBG'];
  if (fgbg === undefined) return 'dark';
  const bg = Number.parseInt(fgbg.split(';').pop() ?? '', 10);
  if (Number.isNaN(bg)) return 'dark';
  // 0-6 and 8 are the dark half of the 16-colour palette; 7 and 9-15 are light.
  return bg === 7 || bg > 8 ? 'light' : 'dark';
}
