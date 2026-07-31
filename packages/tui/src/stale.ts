import { statSync } from 'node:fs';
import { useEffect, useState } from 'react';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Noticing that the code on disk has moved on.
 *
 * A TUI is a long-running process holding a build in memory, and `npm run
 * build` does not reach into it. Twice now that has read as "the feature was
 * never added" — the screen kept drawing a header that had been deleted, and
 * the only clue was that the string no longer existed in the source.
 *
 * So it watches its own entry file. Comparing modification times is enough:
 * this exists to answer "is what I am looking at current", not to verify a
 * build, and anything that needed to be exact would have to be stamped in at
 * build time for no gain.
 */

const POLL_MS = 4000;

function entryPath(): string {
  // .../packages/tui/dist/stale.js -> .../packages/tui/dist/index.js
  return join(dirname(fileURLToPath(import.meta.url)), 'index.js');
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    // Running from source, or mid-rebuild. Either way, nothing to report.
    return 0;
  }
}

export interface Staleness {
  /** The build on disk is newer than the one this process is running. */
  readonly self: boolean;
  /** The daemon started before the build on disk was written. */
  readonly daemon: boolean;
}

/**
 * `daemonStartedAt` is an ISO timestamp from `/health`, or undefined when it
 * has not been asked yet. A daemon older than the build is serving the old
 * engine and the old plugins, which no amount of relaunching the TUI fixes.
 */
export function useStaleBuild(daemonStartedAt: string | undefined): Staleness {
  const [launched] = useState(() => mtimeOf(entryPath()));
  const [current, setCurrent] = useState(launched);

  useEffect(() => {
    const t = setInterval(() => setCurrent(mtimeOf(entryPath())), POLL_MS);
    return () => clearInterval(t);
  }, []);

  return {
    self: isStale(launched, current),
    daemon: daemonIsStale(current, daemonStartedAt),
  };
}

/** The comparisons, separately, because a hook cannot be asserted on. */
export function isStale(launched: number, current: number): boolean {
  return launched > 0 && current > launched;
}

export function daemonIsStale(buildMtime: number, startedAt: string | undefined): boolean {
  if (startedAt === undefined || buildMtime <= 0) return false;
  const started = Date.parse(startedAt);
  return Number.isFinite(started) && buildMtime > started;
}
