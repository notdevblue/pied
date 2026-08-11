import { resolve } from 'node:path';
import { DEFAULT_HOST } from '@pied/shared';
import { findProject } from '../projects.js';

/**
 * Asking the running daemon what it is actually honouring.
 *
 * Whether a daemon is up is answered by asking it and by nothing else — the
 * project registry holds reservations, not claims about what is running — so this
 * is an HTTP request and there is no file to consult instead. The daemon does the
 * comparison itself, because it is the only thing that knows the configuration it
 * was started with; `/health` carries the key *names* and no values.
 *
 * Every uncertain outcome is `undefined`, and `undefined` must never be rendered
 * as "current": no daemon, a daemon serving a different project, a daemon too old
 * to answer, an unparseable config. Reporting freshness that was not verified is
 * the same lie this check exists to catch, moved one step along.
 */

const HEALTH_TIMEOUT_MS = 1000;

interface HealthResponse {
  readonly projectDir?: string;
  readonly startedAt?: string;
  /** Absent when the daemon could not tell, which is not the same as empty. */
  readonly staleConfigKeys?: readonly string[];
}

/**
 * What a process that is already running says about its own configuration.
 *
 * A daemon is the one that matters, but not the only process holding a snapshot —
 * `pied mcp` is its own engine in its own process, and goes stale the same way.
 * So the port and the start time are what a caller *may* know, and a report that
 * has neither still has the fact worth reporting.
 */
export interface LiveConfigState {
  /** Settings the running snapshot differs from the file on. Empty means current. */
  readonly staleConfigKeys: readonly string[];
  /** How to find the process, when the answer came from outside it. */
  readonly port?: number;
  readonly startedAt?: string;
}

export async function askDaemonConfig(
  projectDir: string,
  configuredPort: number,
): Promise<LiveConfigState | undefined> {
  // The same resolution a read-only command uses: the registry's reservation
  // first, the project's own `port` behind it. Never `resolvePort`, which would
  // reserve one — `doctor` reads and registers nothing.
  const port = findProject(projectDir)?.port ?? configuredPort;

  let health: HealthResponse;
  try {
    const res = await fetch(`http://${DEFAULT_HOST}:${port}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    health = (await res.json()) as HealthResponse;
  } catch {
    return undefined;
  }

  // A daemon on this port serving somewhere else says nothing about this
  // project's configuration. That mismatch is its own diagnosis elsewhere
  // (`daemon.otherProject`); here it is simply not an answer.
  if (health.projectDir === undefined || !samePath(health.projectDir, projectDir)) return undefined;
  if (health.staleConfigKeys === undefined || health.startedAt === undefined) return undefined;

  return { port, startedAt: health.startedAt, staleConfigKeys: health.staleConfigKeys };
}

function samePath(a: string, b: string): boolean {
  const x = resolve(a);
  const y = resolve(b);
  // Case-insensitively on Windows, unlike the client's own check: a mismatch here
  // makes the whole check vanish rather than raise anything, and silence is the
  // one outcome worth spending a comparison to avoid.
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}
