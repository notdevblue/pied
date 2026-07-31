import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AnyPlugin, PluginManifest } from '@pied/plugin-api';
import { MANIFEST_FILENAME, parseManifest } from './manifest.js';

/**
 * Plugin discovery and loading.
 *
 * Bundled plugins are scanned by the same code as user-installed ones, from the
 * same manifest format. That is deliberate: the bundled set doubles as the
 * reference implementation of the contract and as its regression test. Later
 * search paths override earlier ones by id, so a user can replace a bundled
 * plugin without forking Pied.
 */

export interface LoadedPlugin {
  readonly id: string;
  readonly dir: string;
  readonly manifest: PluginManifest;
  readonly module: AnyPlugin;
}

export interface FailedPlugin {
  readonly id: string;
  readonly dir: string;
  readonly reason: string;
}

export interface LoadResult {
  readonly loaded: readonly LoadedPlugin[];
  readonly failed: readonly FailedPlugin[];
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function listCandidateDirs(searchDir: string): string[] {
  if (!isDirectory(searchDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(searchDir);
  } catch {
    return [];
  }
  return entries
    .map((name) => join(searchDir, name))
    .filter((p) => isDirectory(p))
    .sort();
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Loads every plugin found under `searchDirs`, in order.
 *
 * Never throws. A malformed manifest, an unimportable entry, or a module with
 * the wrong shape becomes a `FailedPlugin` entry — one bad plugin must not stop
 * the daemon from booting, and Pied must boot with zero plugins present.
 */
export async function loadPlugins(searchDirs: readonly string[]): Promise<LoadResult> {
  const loaded = new Map<string, LoadedPlugin>();
  const failed: FailedPlugin[] = [];

  for (const searchDir of searchDirs) {
    for (const dir of listCandidateDirs(searchDir)) {
      const manifestPath = join(dir, MANIFEST_FILENAME);
      let rawText: string;
      try {
        rawText = readFileSync(manifestPath, 'utf8');
      } catch {
        // Not a plugin directory at all. Not an error — plugin roots can hold
        // README files, caches, or a node_modules folder.
        continue;
      }

      let raw: unknown;
      try {
        raw = JSON.parse(rawText);
      } catch (err) {
        failed.push({ id: dir, dir, reason: `${MANIFEST_FILENAME} is not valid JSON: ${describe(err)}` });
        continue;
      }

      const parsed = parseManifest(raw);
      if (!parsed.ok) {
        const id = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id : dir;
        failed.push({ id, dir, reason: parsed.error });
        continue;
      }
      const manifest = parsed.manifest;

      const entryPath = resolve(dir, manifest.entry);
      let mod: { default?: unknown };
      try {
        mod = (await import(pathToFileURL(entryPath).href)) as { default?: unknown };
      } catch (err) {
        failed.push({ id: manifest.id, dir, reason: `failed to import ${manifest.entry}: ${describe(err)}` });
        continue;
      }

      const shapeError = checkShape(manifest, mod.default);
      if (shapeError) {
        failed.push({ id: manifest.id, dir, reason: shapeError });
        continue;
      }

      // Later search dirs win. Dropping the earlier one is the documented
      // override mechanism, not a collision error.
      loaded.set(manifest.id, { id: manifest.id, dir, manifest, module: mod.default as AnyPlugin });
    }
  }

  return { loaded: [...loaded.values()], failed };
}

function checkShape(manifest: PluginManifest, def: unknown): string | null {
  if (typeof def !== 'object' || def === null) {
    return `${manifest.entry} must have a default export (use defineProvider/defineVcs/defineExtension)`;
  }
  const d = def as Record<string, unknown>;
  const need = (fn: string): string | null =>
    typeof d[fn] === 'function' ? null : `kind "${manifest.kind}" requires a "${fn}" function on the default export`;

  switch (manifest.kind) {
    case 'provider':
      return need('createAdapter');
    case 'vcs':
      return need('detect') ?? need('createProvider');
    case 'extension':
      return need('activate');
  }
}
