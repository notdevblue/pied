import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

/**
 * Picking a directory, ranger-style.
 *
 * The registry only learns about a project when a command is run inside it,
 * which is fine until you want to add one you are not standing in. Typing a
 * path is the fast way and browsing is the way you use when you half-remember
 * where something is, so both are here and they share one cursor.
 *
 * Everything in this file is a plain function over a path. The screen draws
 * what it returns and holds no filesystem knowledge of its own, which is what
 * makes any of it testable.
 */

export interface Entry {
  readonly name: string;
  readonly path: string;
  readonly isDir: boolean;
}

/**
 * A directory listing that cannot throw.
 *
 * Half the places a file browser goes are unreadable — a permission-denied on
 * `C:\System Volume Information` is a normal part of walking a drive, not an
 * error worth ending the session over.
 */
export function listDir(dir: string): Entry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Entry[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      // A dangling link or a file that vanished between readdir and stat.
      continue;
    }
    out.push({ name, path, isDir });
    // A directory with a hundred thousand entries is not worth rendering, and
    // the one you are looking for is not in the tail of it either.
    if (out.length >= MAX_ENTRIES) break;
  }
  return out.sort(byDirThenName);
}

export const MAX_ENTRIES = 2000;

function byDirThenName(a: Entry, b: Entry): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return a.name.localeCompare(b.name);
}

/** Only directories can be projects, so only they are worth stepping into. */
export function dirsOf(dir: string): Entry[] {
  return listDir(dir).filter((e) => e.isDir);
}

/** What makes a directory look like something Pied could work in. */
export function looksLikeProject(dir: string): boolean {
  for (const marker of ['.git', 'pied.config.json', '.pied']) {
    if (existsSync(join(dir, marker))) return true;
  }
  return false;
}

/**
 * One level up, or nothing at the top.
 *
 * `dirname('C:\\')` is `C:\`, and `dirname('/')` is `/`, so the fixed point is
 * how you know you have run out of parents rather than a special case per
 * platform.
 */
export function parentOf(dir: string): string | undefined {
  const up = dirname(dir);
  return up === dir ? undefined : up;
}

/**
 * The drives, when there is no parent left to show.
 *
 * Windows has no single root, so walking up from `C:\Users` and then up again
 * would otherwise dead-end at a column that can never contain `D:`.
 */
export function roots(): Entry[] {
  if (process.platform !== 'win32') return [{ name: sep, path: sep, isDir: true }];
  const out: Entry[] = [];
  for (let c = 'A'.charCodeAt(0); c <= 'Z'.charCodeAt(0); c++) {
    const drive = `${String.fromCharCode(c)}:${sep}`;
    if (existsSync(drive)) out.push({ name: drive, path: drive, isDir: true });
  }
  return out;
}

export interface BrowseState {
  readonly cwd: string;
  readonly cursor: number;
  /** Non-undefined while the user is typing a path instead of browsing. */
  readonly typed: string | undefined;
}

export function startAt(dir: string): BrowseState {
  const at = existsSync(dir) ? resolve(dir) : process.cwd();
  return { cwd: at, cursor: 0, typed: undefined };
}

export interface Columns {
  readonly cwd: string;
  /** Siblings of the current directory; empty at a filesystem root. */
  readonly parent: readonly Entry[];
  readonly parentCursor: number;
  readonly here: readonly Entry[];
  readonly cursor: number;
  /** Contents of whatever is highlighted, so you can see before you step in. */
  readonly preview: readonly Entry[];
  readonly selected: Entry | undefined;
}

export function columnsFor(state: BrowseState): Columns {
  const here = dirsOf(state.cwd);
  const cursor = Math.min(Math.max(0, state.cursor), Math.max(0, here.length - 1));
  const selected = here[cursor];

  const up = parentOf(state.cwd);
  const parent = up === undefined ? roots() : dirsOf(up);
  const name = basename(state.cwd) || state.cwd;
  const parentCursor = Math.max(
    0,
    parent.findIndex((e) => e.name === name || e.path === state.cwd),
  );

  return {
    cwd: state.cwd,
    parent,
    parentCursor,
    here,
    cursor,
    preview: selected ? listDir(selected.path) : [],
    selected,
  };
}

export type BrowseAction =
  | { readonly kind: 'state'; readonly state: BrowseState }
  | { readonly kind: 'add'; readonly dir: string }
  | { readonly kind: 'close' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ignore' };

export interface BrowseKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly pageUp?: boolean;
  readonly pageDown?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly tab?: boolean;
}

/**
 * One keystroke.
 *
 * Typing a path is a mode, and it says so: the footer changes and the columns
 * stop responding to the arrows. It is entered deliberately with `/` and left
 * with esc, which is the same shape as the slash commands on the other screen.
 */
export function browseKey(
  state: BrowseState,
  input: string,
  key: BrowseKey,
  page = 10,
): BrowseAction {
  if (state.typed !== undefined) return typedKey(state, input, key);
  if (key.escape) return { kind: 'close' };
  if (input === '/') return { kind: 'state', state: { ...state, typed: '' } };

  const here = dirsOf(state.cwd);
  const move = (delta: number): BrowseAction => ({
    kind: 'state',
    state: { ...state, cursor: Math.min(Math.max(0, state.cursor + delta), Math.max(0, here.length - 1)) },
  });

  if (key.upArrow || input === 'k') return move(-1);
  if (key.downArrow || input === 'j') return move(1);
  if (key.pageUp) return move(-page);
  if (key.pageDown) return move(page);

  if (key.leftArrow || input === 'h') {
    const up = parentOf(state.cwd);
    if (up === undefined) return { kind: 'ignore' };
    // Land on the directory you just left, the way a file manager does.
    const name = basename(state.cwd);
    const cursor = Math.max(0, dirsOf(up).findIndex((e) => e.name === name));
    return { kind: 'state', state: { cwd: up, cursor, typed: undefined } };
  }

  if (key.rightArrow || input === 'l') {
    const target = here[state.cursor];
    if (!target) return { kind: 'ignore' };
    return { kind: 'state', state: { cwd: target.path, cursor: 0, typed: undefined } };
  }

  // Enter takes the highlighted row, which is what a cursor in the middle
  // column has to mean. The first cut added the directory you were standing in
  // instead — defensible on its own and baffling next to a highlight sitting on
  // something else. The preview column already shows what is inside it, so
  // there is nothing to step in for.
  //
  // With nothing to highlight there is one thing enter could mean, so it means
  // that: add where you are.
  if (key.return) return { kind: 'add', dir: here[state.cursor]?.path ?? state.cwd };
  return { kind: 'ignore' };
}

function typedKey(state: BrowseState, input: string, key: BrowseKey): BrowseAction {
  const typed = state.typed ?? '';
  if (key.escape) return { kind: 'state', state: { ...state, typed: undefined } };
  if (key.return) {
    const target = resolve(typed.trim());
    if (!existsSync(target)) return { kind: 'error', message: `${target} does not exist` };
    let isDir = false;
    try {
      isDir = statSync(target).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) return { kind: 'error', message: `${target} is not a directory` };
    // Land there rather than adding blind, so what gets registered is something
    // you have looked at.
    return { kind: 'state', state: { cwd: target, cursor: 0, typed: undefined } };
  }
  if (key.backspace || key.delete) {
    return { kind: 'state', state: { ...state, typed: typed.slice(0, -1) } };
  }
  if (key.tab) {
    const completed = complete(typed);
    return completed === typed ? { kind: 'ignore' } : { kind: 'state', state: { ...state, typed: completed } };
  }
  if (key.ctrl && (input === 'u' || input === String.fromCharCode(21))) {
    return { kind: 'state', state: { ...state, typed: '' } };
  }
  if (key.ctrl || key.meta || input.length === 0) return { kind: 'ignore' };
  return { kind: 'state', state: { ...state, typed: typed + input.replace(/[\r\n]/g, '') } };
}

/**
 * Tab completion over the one unambiguous prefix.
 *
 * It refuses to guess: with two candidates it fills in as much as they share
 * and stops, which is what every shell does and what stops a keystroke from
 * silently choosing the wrong directory.
 */
export function complete(typed: string): string {
  const trimmed = typed.trim();
  if (trimmed.length === 0) return typed;
  const ends = trimmed.endsWith(sep) || trimmed.endsWith('/');
  const dir = ends ? trimmed : dirname(trimmed);
  const stem = ends ? '' : basename(trimmed);
  const candidates = dirsOf(dir).filter((e) =>
    e.name.toLowerCase().startsWith(stem.toLowerCase()),
  );
  if (candidates.length === 0) return typed;
  if (candidates.length === 1) return join(dir, candidates[0]!.name) + sep;

  let shared = candidates[0]!.name;
  for (const c of candidates) {
    while (shared.length > 0 && !c.name.toLowerCase().startsWith(shared.toLowerCase())) {
      shared = shared.slice(0, -1);
    }
  }
  return shared.length > stem.length ? join(dir, shared) : typed;
}

