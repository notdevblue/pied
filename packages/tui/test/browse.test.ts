import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  browseKey,
  columnsFor,
  complete,
  dirsOf,
  listDir,
  looksLikeProject,
  parentOf,
  startAt,
  type BrowseState,
} from '../src/browse.js';

/**
 * The directory picker, over a real filesystem.
 *
 * Mocking `fs` here would test the mock: what this needs to get right is the
 * awkward parts of a real one — a directory it cannot read, a path that stops
 * having a parent, and a completion with two candidates.
 */

let root: string;

function state(over: Partial<BrowseState> = {}): BrowseState {
  return { cwd: root, cursor: 0, typed: undefined, ...over };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pied-browse-'));
  mkdirSync(join(root, 'alpha'));
  mkdirSync(join(root, 'alpha', 'nested'));
  mkdirSync(join(root, 'alphabet'));
  mkdirSync(join(root, 'beta'));
  mkdirSync(join(root, 'beta', '.git'));
  writeFileSync(join(root, 'loose.txt'), 'x');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('listing', () => {
  it('puts directories first and files after, each alphabetical', () => {
    expect(listDir(root).map((e) => e.name)).toEqual([
      'alpha',
      'alphabet',
      'beta',
      'loose.txt',
    ]);
  });

  it('offers only directories to step into', () => {
    expect(dirsOf(root).map((e) => e.name)).toEqual(['alpha', 'alphabet', 'beta']);
  });

  /**
   * Walking a drive means walking into places you cannot read. A
   * permission-denied is a normal part of that, not the end of the session.
   */
  it('returns nothing for a directory it cannot read, instead of throwing', () => {
    expect(listDir(join(root, 'does-not-exist'))).toEqual([]);
    expect(() => listDir(join(root, 'loose.txt'))).not.toThrow();
  });

  it('knows what looks like a project', () => {
    expect(looksLikeProject(join(root, 'beta'))).toBe(true);
    expect(looksLikeProject(join(root, 'alpha'))).toBe(false);
  });
});

describe('walking', () => {
  it('runs out of parents at the root rather than looping', () => {
    let dir = root;
    for (let i = 0; i < 40; i++) {
      const up = parentOf(dir);
      if (up === undefined) break;
      dir = up;
    }
    expect(parentOf(dir)).toBeUndefined();
  });

  it('steps in on the right arrow and back out on the left', () => {
    const inAlpha = browseKey(state(), '', { rightArrow: true });
    expect(inAlpha).toMatchObject({ kind: 'state', state: { cwd: join(root, 'alpha') } });

    const back = browseKey(state({ cwd: join(root, 'alpha') }), '', { leftArrow: true });
    expect(back).toMatchObject({ kind: 'state', state: { cwd: root } });
    // And lands on the directory it just left, the way a file manager does.
    if (back.kind === 'state') {
      expect(dirsOf(root)[back.state.cursor]?.name).toBe('alpha');
    }
  });

  it('cannot move the cursor off either end', () => {
    expect(browseKey(state({ cursor: 0 }), '', { upArrow: true })).toMatchObject({
      state: { cursor: 0 },
    });
    expect(browseKey(state({ cursor: 2 }), '', { downArrow: true })).toMatchObject({
      state: { cursor: 2 },
    });
  });

  it('shows where you came from, where you are, and what is inside the cursor', () => {
    const cols = columnsFor(state({ cwd: join(root, 'alpha') }));
    expect(cols.parent.map((e) => e.name)).toEqual(['alpha', 'alphabet', 'beta']);
    expect(cols.parent[cols.parentCursor]?.name).toBe('alpha');
    expect(cols.here.map((e) => e.name)).toEqual(['nested']);
    expect(cols.selected?.name).toBe('nested');
  });

  /**
   * The highlight is what enter takes.
   *
   * The first cut added the directory you were standing in, which is defensible
   * on its own and baffling next to a cursor sitting on something else. The
   * preview column already shows what is inside the highlighted row, so there
   * is nothing to step into first.
   */
  it('adds the highlighted directory', () => {
    expect(browseKey(state({ cursor: 2 }), '', { return: true })).toEqual({
      kind: 'add',
      dir: join(root, 'beta'),
    });
  });

  it('falls back to where you are when there is nothing to highlight', () => {
    // One thing enter could mean here, so it means that.
    const empty = join(root, 'alphabet');
    expect(browseKey(state({ cwd: empty }), '', { return: true })).toEqual({
      kind: 'add',
      dir: empty,
    });
  });

  it('starts somewhere real when handed a path that is not', () => {
    expect(startAt(join(root, 'gone')).cwd).toBe(resolve(process.cwd()));
    expect(startAt(root).cwd).toBe(resolve(root));
  });
});

describe('typing a path', () => {
  it('is a mode entered on purpose and left on escape', () => {
    // Starts empty: the main reason to type a path is to paste an absolute
    // one, and a pre-filled buffer would have to be cleared first every time.
    const opened = browseKey(state(), '/', {});
    expect(opened).toMatchObject({ kind: 'state', state: { typed: '' } });
    expect(browseKey(state({ typed: root }), '', { escape: true })).toMatchObject({
      state: { typed: undefined },
    });
  });

  it('goes there rather than adding blind', () => {
    const target = join(root, 'beta');
    expect(browseKey(state({ typed: target }), '', { return: true })).toMatchObject({
      kind: 'state',
      state: { cwd: resolve(target), typed: undefined },
    });
  });

  it('says so when the path is wrong, instead of registering nothing', () => {
    expect(browseKey(state({ typed: join(root, 'nope') }), '', { return: true })).toMatchObject({
      kind: 'error',
    });
    expect(browseKey(state({ typed: join(root, 'loose.txt') }), '', { return: true })).toMatchObject(
      { kind: 'error', message: expect.stringContaining('not a directory') },
    );
  });

  /**
   * Completion refuses to guess.
   *
   * `alpha` and `alphabet` share a prefix, so tab fills in what they agree on
   * and stops — one keystroke silently choosing the wrong directory is how you
   * register a project you never meant to.
   */
  it('completes only as far as the candidates agree', () => {
    expect(complete(join(root, 'al'))).toBe(join(root, 'alpha'));
    expect(complete(join(root, 'b'))).toBe(join(root, 'beta') + sep);
    expect(complete(join(root, 'zzz'))).toBe(join(root, 'zzz'));
  });

  it('leaves the path alone when the candidates agree on nothing', () => {
    // `alpha`, `alphabet` and `beta` share no prefix, so there is nothing to
    // fill in and tab does not invent one.
    expect(complete(root + sep)).toBe(root + sep);
  });
});
