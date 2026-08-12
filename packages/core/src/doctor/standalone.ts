import type { DoctorReport } from '@pied/plugin-api';
import { loadConfig } from '../config.js';
import { openProbeRegistry } from '../plugins/detect.js';
import { newestBuildMtime } from '../stalebuild.js';
import { askDaemonConfig } from './daemon.js';
import { runDoctor } from './index.js';

/**
 * Diagnose without a daemon.
 *
 * `pied doctor` has to work on a fresh clone before anything is running — that
 * is the first thing an agent setting Pied up will call. Loading plugins and
 * probing them needs no event log and no engine, so this path deliberately
 * creates neither: running it must not write state or race a live daemon.
 */
export async function runStandaloneDoctor(
  projectDir: string,
  pluginDirs?: readonly string[],
): Promise<DoctorReport> {
  const { config, warnings } = loadConfig(projectDir);

  // Shared with the pre-flight a work command runs before it opens a socket: both
  // have to answer "is this a project" without writing anything, and a second copy
  // of that setup is where the two answers start disagreeing.
  const { registry, searchPaths, dispose } = await openProbeRegistry(
    projectDir,
    config,
    pluginDirs,
  );

  const vcs = await registry.detectVcs(projectDir);

  // The one thing this path cannot answer from disk: a daemon may already be
  // running the configuration this just read, from before it was written. Asked
  // over HTTP because that is the only way to know a daemon is up at all — and it
  // stays daemon-free in the sense that matters, since nothing is started.
  const live = await askDaemonConfig(projectDir, config.port);

  const report = await runDoctor({
    registry,
    config,
    projectDir,
    ...(vcs === undefined ? {} : { vcsDetected: vcs.id }),
    ...(live === undefined ? {} : { live }),
    // Read here, in the process launched from the checkout: the daemon may run from
    // the same tree but this is the side that can find its dist. Paired with the
    // daemon's `startedAt` above, it answers whether a rebuild has outrun it.
    buildMtimeMs: newestBuildMtime(),
    configWarnings: warnings,
    searchPaths,
  });

  await dispose();
  return report;
}
