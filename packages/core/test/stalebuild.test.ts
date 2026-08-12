import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildIsStale, newestMtimeUnder } from '../src/stalebuild.js';

describe('buildIsStale', () => {
  const started = '2026-08-11T00:00:00Z';
  const startedMs = Date.parse(started);

  it('is stale once the build on disk is newer than the boot time', () => {
    expect(buildIsStale(started, startedMs + 1000)).toBe(true);
  });

  it('is not stale when the build predates the boot', () => {
    expect(buildIsStale(started, startedMs - 1000)).toBe(false);
  });

  it('says nothing when the build could not be read', () => {
    // 0 is "nothing to compare", not "older than everything" — reporting it as
    // fresh would be a freshness nobody verified.
    expect(buildIsStale(started, 0)).toBe(false);
    expect(buildIsStale(started, -1)).toBe(false);
  });

  it('says nothing when there is no boot time or it is unparseable', () => {
    expect(buildIsStale(undefined, startedMs + 1000)).toBe(false);
    expect(buildIsStale('not a date', startedMs + 1000)).toBe(false);
  });
});

describe('newestMtimeUnder', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pied-mtime-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const stamp = (path: string, epochSeconds: number): void => {
    writeFileSync(path, '');
    utimesSync(path, epochSeconds, epochSeconds);
  };

  it('is 0 for a directory that does not exist', () => {
    expect(newestMtimeUnder([join(dir, 'nope')])).toBe(0);
  });

  it('takes the newest .js mtime, walking into subdirectories', () => {
    stamp(join(dir, 'a.js'), 1000);
    mkdirSync(join(dir, 'sub'));
    stamp(join(dir, 'sub', 'b.js'), 2000);
    expect(newestMtimeUnder([dir])).toBe(2000 * 1000);
  });

  it('ignores files that are not .js, including .js.map and .d.ts', () => {
    stamp(join(dir, 'old.js'), 1000);
    // Newer, but not runtime code — tsc writes these alongside the .js and they
    // must not be what decides staleness.
    stamp(join(dir, 'new.js.map'), 5000);
    stamp(join(dir, 'new.d.ts'), 5000);
    expect(newestMtimeUnder([dir])).toBe(1000 * 1000);
  });
});
