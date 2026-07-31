import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where Pied keeps state and looks for plugins.
 *
 * Search order matters: later directories override earlier ones by plugin id,
 * so a user can drop in a replacement for a bundled plugin without forking.
 */

/**
 * Where the home path itself is remembered.
 *
 * It cannot live in PIED_HOME — that is the thing it locates. So there is one
 * file at a path that is never configurable, holding one value, and it is the
 * only file in Pied that works this way.
 */
export function bootstrapFile(): string {
  return join(homedir(), '.piedrc');
}

/** Cleared by `setPiedHome`; the file cannot change any other way mid-process. */
let cachedHome: string | undefined;

export function piedHome(): string {
  // The environment always wins and is never cached: a test that sets it per
  // case, and a launcher that exports it, both depend on that.
  const override = process.env['PIED_HOME'];
  if (override && override.length > 0) return resolve(override);
  if (cachedHome !== undefined) return cachedHome;

  cachedHome = readBootstrap() ?? defaultHome();
  return cachedHome;
}

function readBootstrap(): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(bootstrapFile(), 'utf8')) as { home?: unknown };
    return typeof raw.home === 'string' && raw.home.length > 0 ? resolve(raw.home) : undefined;
  } catch {
    // No bootstrap, or one we cannot read. The default is always usable.
    return undefined;
  }
}

function defaultHome(): string {
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA'];
    if (appData) return join(appData, 'pied');
  }
  return join(homedir(), '.pied');
}

/** Point every future run at a different home. Creates nothing else. */
export function setPiedHome(dir: string): string {
  const home = resolve(dir);
  mkdirSync(home, { recursive: true });
  const tmp = `${bootstrapFile()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ home }, null, 2)}\n`);
  renameSync(tmp, bootstrapFile());
  cachedHome = home;
  return home;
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

/**
 * Where an auto-started daemon's stderr goes.
 *
 * A detached daemon has no terminal, so without this its logs are discarded and
 * the only advice available when it misbehaves is "start it by hand and watch" —
 * which is not advice, it is a missing feature.
 */
export function daemonLogFile(): string {
  return join(piedHome(), 'logs', 'daemon.log');
}

/**
 * Machine-wide defaults, which a project's own config overrides.
 *
 * "Pick a model once" has to land somewhere that is not a project, and this is
 * the only per-machine directory there is.
 */
export function machineConfigFile(): string {
  return join(piedHome(), 'config.json');
}

/**
 * Which projects Pied knows about, and the port each one's daemon uses.
 *
 * Machine-wide rather than per project — a project cannot hold the list of all
 * projects, and the port has to be resolvable before its daemon exists.
 */
export function projectsFile(): string {
  return join(piedHome(), 'projects.json');
}

export function eventLogFile(projectDir: string): string {
  return join(projectDir, '.pied', 'pied.sqlite');
}

export function configFile(projectDir: string): string {
  return join(projectDir, 'pied.config.json');
}
