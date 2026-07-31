import { loadConfig } from './config.js';
import { silentLogger } from './logger.js';
import { piedHome, pluginSearchDirs } from './paths.js';
import { loadPlugins } from './plugins/loader.js';
import { PluginRegistry } from './plugins/registry.js';

/**
 * What each provider says it can run.
 *
 * A surface that wants to offer a choice of model has to get the list from the
 * provider — hardcoding one in the UI would be a second copy of a fact that
 * lives in a plugin, and it would be wrong the first time a provider adds a
 * model. `probe()` is where a provider advertises them, so this is the same
 * path `doctor` takes, minus the diagnosis.
 *
 * No daemon and no event log, deliberately: the first thing this is used for is
 * a first-run screen, which happens before anything is running.
 */

export interface ProviderModels {
  readonly id: string;
  readonly available: boolean;
  readonly models: readonly string[];
}

export async function providerModels(
  projectDir: string,
  pluginDirs?: readonly string[],
): Promise<ProviderModels[]> {
  const { config } = loadConfig(projectDir);
  const registry = new PluginRegistry({
    logger: silentLogger,
    piedHome: piedHome(),
    projectDir,
    configFor: (id) => config.plugins[id] ?? {},
    requestUserApproval: async () => false,
    emit: () => {},
  });

  const { loaded, failed } = await loadPlugins(pluginDirs ?? pluginSearchDirs(projectDir));
  await registry.init(loaded, failed);

  const out: ProviderModels[] = [];
  for (const id of registry.providerIds()) {
    const adapter = registry.provider(id);
    if (!adapter) continue;
    try {
      const probe = await adapter.probe();
      out.push({ id, available: probe.available, models: probe.models });
    } catch {
      // `probe()` must not throw, but a plugin that breaks the rule must not
      // take the caller down with it — an empty list is still a usable answer.
      out.push({ id, available: false, models: [] });
    }
  }
  return out;
}

/** Every model any loaded provider offers, deduplicated, in provider order. */
export function allModels(providers: readonly ProviderModels[]): string[] {
  const seen = new Set<string>();
  for (const p of providers) {
    for (const m of p.models) seen.add(m);
  }
  return [...seen];
}
