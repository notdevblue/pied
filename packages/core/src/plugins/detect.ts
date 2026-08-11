import type { PiedConfig } from '../config.js';
import { loadConfig } from '../config.js';
import { silentLogger } from '../logger.js';
import { piedHome, pluginSearchDirs } from '../paths.js';
import { loadPlugins } from './loader.js';
import { PluginRegistry } from './registry.js';

/**
 * A plugin registry for asking questions, with no event log and no engine.
 *
 * `pied doctor` needs one on a cold clone, and so does anything that has to know
 * whether this directory is a project *before* deciding to open a socket in it.
 * Both must be able to run without writing state: opening an event log is what
 * puts `.pied/pied.sqlite` in a folder nobody works in, and reserving a port is
 * what puts that folder in the project registry.
 *
 * Extracted rather than written twice. The second copy is where the two answers
 * start disagreeing about which plugins were asked.
 */
export interface ProbeRegistry {
  readonly registry: PluginRegistry;
  readonly searchPaths: readonly string[];
  dispose(): Promise<void>;
}

export async function openProbeRegistry(
  projectDir: string,
  config: PiedConfig,
  pluginDirs?: readonly string[],
): Promise<ProbeRegistry> {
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

  return { registry, searchPaths, dispose: () => registry.dispose() };
}

/**
 * Which VCS plugin claims this directory, if any.
 *
 * The question a command that is about to *create* work has to answer first. A
 * `pied propose` run in a scratch directory registered it as a project, took port
 * 4519, wrote an event log there and recorded a plan whose tasks could never
 * acquire a workspace — the engine's own warning went to the daemon's stderr,
 * where the person who ran the command never saw it. So the check has to happen
 * before any of that, which means outside the daemon, which means here.
 *
 * `find`-shaped because "nothing claimed it" is the answer, not a failure: the
 * caller decides whether that is fatal, and for a read-only command it is not.
 */
export async function findProjectVcs(projectDir: string): Promise<string | undefined> {
  const { config } = loadConfig(projectDir);
  const probe = await openProbeRegistry(projectDir, config);
  try {
    return (await probe.registry.detectVcs(projectDir))?.id;
  } finally {
    await probe.dispose();
  }
}
