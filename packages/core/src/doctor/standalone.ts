import type { DoctorReport } from '@pied/plugin-api';
import { loadConfig } from '../config.js';
import { silentLogger } from '../logger.js';
import { piedHome, pluginSearchDirs } from '../paths.js';
import { loadPlugins } from '../plugins/loader.js';
import { PluginRegistry } from '../plugins/registry.js';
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

  const registry = new PluginRegistry({
    logger: silentLogger,
    piedHome: piedHome(),
    projectDir,
    configFor: (id) => config.plugins[id] ?? {},
    requestUserApproval: async () => false,
    emit: () => {},
  });

  const searchPaths = pluginDirs ?? pluginSearchDirs(projectDir);
  const { loaded, failed } = await loadPlugins(searchPaths);
  await registry.init(loaded, failed);

  const vcs = await registry.detectVcs(projectDir);

  const report = await runDoctor({
    registry,
    config,
    projectDir,
    ...(vcs === undefined ? {} : { vcsDetected: vcs.id }),
    configWarnings: warnings,
    searchPaths,
  });

  await registry.dispose();
  return report;
}
