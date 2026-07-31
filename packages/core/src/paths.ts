import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where Pied keeps state and looks for plugins.
 *
 * Search order matters: later directories override earlier ones by plugin id,
 * so a user can drop in a replacement for a bundled plugin without forking.
 */

export function piedHome(): string {
  const override = process.env['PIED_HOME'];
  if (override && override.length > 0) return resolve(override);
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA'];
    if (appData) return join(appData, 'pied');
  }
  return join(homedir(), '.pied');
}

/** The `packages/plugins` directory shipped with this build. */
export function bundledPluginsDir(): string {
  // .../packages/core/dist/paths.js -> .../packages/plugins
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..', 'plugins');
}

export function pluginSearchDirs(projectDir: string): string[] {
  return [bundledPluginsDir(), join(piedHome(), 'plugins'), join(projectDir, '.pied', 'plugins')];
}

export function eventLogFile(projectDir: string): string {
  return join(projectDir, '.pied', 'pied.sqlite');
}

export function configFile(projectDir: string): string {
  return join(projectDir, 'pied.config.json');
}
