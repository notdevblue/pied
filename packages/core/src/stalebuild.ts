import { readdirSync, statSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Noticing that the daemon on this port is running code the checkout has moved
 * past.
 *
 * The mechanism is already half here: `/health` reports `startedAt` precisely so
 * a client can tell the daemon is older than the build on disk (daemon.ts says
 * so). Only the TUI ever consumed it — `stale.ts` compares its own entry's mtime
 * to that timestamp and prints a line. So a person driving the daemon through the
 * CLI, or asking `pied doctor`, was never told; they rebuilt, the detached daemon
 * kept the engine and plugins it booted with in memory, and the old behaviour read
 * as "the feature was never added" — the same failure `stale.ts` was written
 * against, on the surface that never got the fix.
 *
 * This is the client side of that comparison, shared by `pied doctor` and the CLI
 * so both surfaces answer it. It only ever *reports*: auto-restarting a daemon on
 * a rebuild would lose the turn every live session is in, which is why `stale.ts`
 * detects without acting and the `config.stale` fix is a `pied stop` a person runs.
 */

/**
 * The dist directories the daemon actually loads, derived from this module's own
 * location the same way `daemonEntry()`/`webDir()` find theirs.
 *
 * Only what the daemon runs: `core`, `shared`, `plugin-api`, `cli` (the daemon is
 * `cli/dist/bin.js daemon`) and the bundled plugins. Not `tui` or `mcp` — those
 * are other processes, and a rebuild of one does not make this daemon stale. Not
 * `web` — the SPA is read from disk per request, so a rebuilt page needs no
 * restart and counting it would report a daemon stale that is serving the current
 * page.
 */
export function daemonBuildDirs(): readonly string[] {
  // .../packages/core/{dist,src}/stalebuild.{js,ts} -> repo root, three up from the
  // directory either build layout puts this file in.
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const packages = join(root, 'packages');
  const dirs = [
    join(packages, 'core', 'dist'),
    join(packages, 'shared', 'dist'),
    join(packages, 'plugin-api', 'dist'),
    join(packages, 'cli', 'dist'),
  ];
  try {
    for (const entry of readdirSync(join(packages, 'plugins'), { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(packages, 'plugins', entry.name, 'dist'));
    }
  } catch {
    // No plugins directory here (an install layout that is not this checkout). The
    // core dirs still answer the question; a missing one is skipped below.
  }
  return dirs;
}

/**
 * The newest `.js` mtime anywhere under the given directories, or 0 when none can
 * be read.
 *
 * Every `.js`, walked recursively, and not just each package's entry: `tsc` only
 * rewrites the outputs whose inputs changed, so a core-only edit never touches
 * `cli/dist/bin.js`, and an entry-only check would miss exactly the common case.
 * 0 means "nothing to compare" and must never be read as fresh — the comparison
 * below returns `false` for it rather than a spurious pass.
 *
 * Never throws: it runs inside `pied doctor`, which has to stay usable when the
 * filesystem does not cooperate, and inside every CLI connect, which must not die
 * over a stat.
 */
export function newestMtimeUnder(dirs: readonly string[]): number {
  let newest = 0;
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.js')) {
        try {
          const m = statSync(full).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          // Vanished between readdir and stat, or unreadable — the next file still
          // counts, and a stale answer beats no answer here.
        }
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return newest;
}

/** The newest mtime across the daemon's own build outputs, or 0 when unreadable. */
export function newestBuildMtime(): number {
  return newestMtimeUnder(daemonBuildDirs());
}

/**
 * The build on disk is newer than the process that booted at `startedAt`.
 *
 * The comparison, separately, because it is the part worth asserting on and a
 * filesystem walk is not. `buildMtimeMs <= 0` is "could not read the build", which
 * is not staleness: freshness that was not verified must not be reported as a
 * problem any more than as a pass.
 */
export function buildIsStale(startedAt: string | undefined, buildMtimeMs: number): boolean {
  if (startedAt === undefined || buildMtimeMs <= 0) return false;
  const started = Date.parse(startedAt);
  return Number.isFinite(started) && buildMtimeMs > started;
}
