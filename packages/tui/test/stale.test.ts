import { describe, expect, it } from 'vitest';
import { daemonIsStale, isStale } from '../src/stale.js';

/**
 * Knowing the code on disk has moved on.
 *
 * A long-running TUI holds the build it started with, and twice that read as
 * "the feature was never added" — the screen kept drawing a header that had
 * been deleted, and the only clue was that the string no longer existed in the
 * source. Modification times are enough to answer "is this current".
 */

describe('the running process', () => {
  it('is stale once the build on disk is newer than the one it started with', () => {
    expect(isStale(1000, 2000)).toBe(true);
    expect(isStale(2000, 2000)).toBe(false);
    expect(isStale(2000, 1000)).toBe(false);
  });

  it('says nothing when it cannot read its own entry', () => {
    // Running from source, or caught mid-rebuild. Silence beats a false alarm.
    expect(isStale(0, 5000)).toBe(false);
  });
});

describe('the daemon', () => {
  it('is stale when it booted before the build was written', () => {
    const built = Date.parse('2026-07-31T12:00:00Z');
    expect(daemonIsStale(built, '2026-07-31T11:00:00Z')).toBe(true);
    expect(daemonIsStale(built, '2026-07-31T13:00:00Z')).toBe(false);
  });

  it('holds its tongue without a timestamp or a build to compare', () => {
    expect(daemonIsStale(1000, undefined)).toBe(false);
    expect(daemonIsStale(0, '2026-07-31T11:00:00Z')).toBe(false);
    expect(daemonIsStale(1000, 'not a date')).toBe(false);
  });
});
