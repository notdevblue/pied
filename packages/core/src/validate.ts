import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DoctorCheck, PluginKind, PluginManifest } from '@pied/plugin-api';
import { PLUGIN_API_VERSION } from '@pied/plugin-api';
import { MANIFEST_FILENAME, parseManifest } from './plugins/manifest.js';

/**
 * Plugin validation.
 *
 * Reports contract violations in the same DoctorCheck shape that `pied doctor`
 * uses, so the diagnose/fix loop works identically. A fix.command must be a
 * command that CHANGES something; violations with no such command carry no fix.
 */

export interface ValidateResult {
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
  readonly manifest?: PluginManifest;
}

function fail(id: string, detail: string, fix?: DoctorCheck['fix']): DoctorCheck {
  return { id, status: 'fail', detail, ...(fix === undefined ? {} : { fix }) };
}

function pass(id: string, detail: string): DoctorCheck {
  return { id, status: 'pass', detail };
}

function warn(id: string, detail: string): DoctorCheck {
  return { id, status: 'warn', detail };
}

/**
 * Validate a plugin directory for contract violations.
 *
 * This does NOT load the module at runtime. It checks:
 * - Manifest presence and validity
 * - Entry file existence
 * - TypeScript configuration (if present)
 * - Build output existence
 *
 * For a full load test, use the plugin loader directly.
 */
export async function validatePlugin(dir: string): Promise<ValidateResult> {
  const checks: DoctorCheck[] = [];
  const absDir = resolve(dir);

  if (!existsSync(absDir)) {
    checks.push(fail('plugin.dir', `plugin directory does not exist: ${absDir}`));
    return { ok: false, checks };
  }

  if (!statSync(absDir).isDirectory()) {
    checks.push(fail('plugin.dir', `not a directory: ${absDir}`));
    return { ok: false, checks };
  }

  const manifestPath = join(absDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    checks.push(
      fail(
        'plugin.manifest',
        `${MANIFEST_FILENAME} not found in ${absDir}`,
        {
          command: `touch "${manifestPath}"`,
          automatable: false,
          reason: 'Creating a manifest requires knowing what kind of plugin this is.',
        },
      ),
    );
    return { ok: false, checks };
  }

  let rawText: string;
  try {
    rawText = readFileSync(manifestPath, 'utf8');
  } catch (err) {
    checks.push(
      fail('plugin.manifest.read', `cannot read ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`),
    );
    return { ok: false, checks };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    checks.push(
      fail(
        'plugin.manifest.json',
        `${MANIFEST_FILENAME} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return { ok: false, checks };
  }

  const parsed = parseManifest(raw);
  if (!parsed.ok) {
    checks.push(fail('plugin.manifest.schema', parsed.error));
    return { ok: false, checks };
  }

  const manifest = parsed.manifest;
  checks.push(pass('plugin.manifest', `valid manifest for "${manifest.id}" (${manifest.kind})`));

  if (manifest.apiVersion !== PLUGIN_API_VERSION) {
    checks.push(
      fail(
        'plugin.apiVersion',
        `apiVersion ${manifest.apiVersion} does not match current version ${PLUGIN_API_VERSION}`,
        {
          command: `Update "apiVersion" to ${PLUGIN_API_VERSION} in ${manifestPath}`,
          automatable: false,
          reason: 'Changing the API version may require code changes.',
        },
      ),
    );
  } else {
    checks.push(pass('plugin.apiVersion', `apiVersion ${PLUGIN_API_VERSION}`));
  }

  const entryPath = resolve(absDir, manifest.entry);
  if (!existsSync(entryPath)) {
    const srcEntry = manifest.entry.replace(/^\.\/dist\//, './src/').replace(/\.js$/, '.ts');
    const srcPath = resolve(absDir, srcEntry);
    if (existsSync(srcPath)) {
      checks.push(
        fail(
          'plugin.entry',
          `entry "${manifest.entry}" does not exist (source ${srcEntry} found, but not built)`,
          {
            command: `cd "${absDir}" && npm run build`,
            automatable: true,
          },
        ),
      );
    } else {
      checks.push(
        fail(
          'plugin.entry',
          `entry "${manifest.entry}" does not exist`,
          {
            command: `Create the entry file at ${srcPath}`,
            automatable: false,
            reason: 'Only the author knows what the entry should contain.',
          },
        ),
      );
    }
  } else {
    checks.push(pass('plugin.entry', `entry ${manifest.entry} exists`));
  }

  const tsconfigPath = join(absDir, 'tsconfig.json');
  if (existsSync(tsconfigPath)) {
    checks.push(pass('plugin.tsconfig', 'tsconfig.json present'));
  } else {
    checks.push(warn('plugin.tsconfig', 'no tsconfig.json (optional for .mjs plugins)'));
  }

  const packageJsonPath = join(absDir, 'package.json');
  if (existsSync(packageJsonPath)) {
    try {
      const pkgRaw = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as Record<string, unknown>;
      const deps = (pkgRaw['dependencies'] ?? {}) as Record<string, string>;
      if ('@pied/plugin-api' in deps) {
        checks.push(pass('plugin.deps', '@pied/plugin-api is in dependencies'));
      } else {
        checks.push(
          warn(
            'plugin.deps',
            '@pied/plugin-api not found in dependencies (required for type checking)',
          ),
        );
      }
    } catch {
      checks.push(warn('plugin.package', 'package.json is not valid JSON'));
    }
  }

  checks.push(...validateKindContract(manifest.kind, manifest.id));

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks, manifest };
}

function validateKindContract(kind: PluginKind, id: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  switch (kind) {
    case 'provider':
      checks.push(
        pass(
          `plugin.${id}.contract`,
          'provider must export { createAdapter(host) }',
        ),
      );
      break;
    case 'vcs':
      checks.push(
        pass(
          `plugin.${id}.contract`,
          'vcs must export { detect(dir), createProvider(host) }',
        ),
      );
      break;
    case 'extension':
      checks.push(
        pass(
          `plugin.${id}.contract`,
          'extension must export { activate(ctx, host) }',
        ),
      );
      break;
  }
  return checks;
}

/**
 * Validate and attempt to load a plugin module.
 *
 * This actually imports the module and checks its shape against the contract.
 * Use this for full verification.
 */
export async function validateAndLoad(
  dir: string,
): Promise<ValidateResult & { module?: unknown }> {
  const basic = await validatePlugin(dir);
  if (!basic.ok || !basic.manifest) {
    return basic;
  }

  const checks = [...basic.checks];
  const manifest = basic.manifest;
  const entryPath = resolve(dir, manifest.entry);

  if (!existsSync(entryPath)) {
    return { ok: false, checks, manifest };
  }

  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(entryPath).href)) as { default?: unknown };
  } catch (err) {
    checks.push(
      fail(
        'plugin.load',
        `failed to import ${manifest.entry}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return { ok: false, checks, manifest };
  }

  const def = mod.default;
  if (typeof def !== 'object' || def === null) {
    checks.push(
      fail(
        'plugin.export',
        `${manifest.entry} must have a default export (use defineProvider/defineVcs/defineExtension)`,
      ),
    );
    return { ok: false, checks, manifest };
  }

  const d = def as Record<string, unknown>;
  const need = (fn: string): DoctorCheck | null =>
    typeof d[fn] === 'function'
      ? null
      : fail(
          `plugin.${manifest.id}.${fn}`,
          `kind "${manifest.kind}" requires a "${fn}" function on the default export`,
        );

  switch (manifest.kind) {
    case 'provider': {
      const err = need('createAdapter');
      if (err) {
        checks.push(err);
        return { ok: false, checks, manifest };
      }
      break;
    }
    case 'vcs': {
      const detectErr = need('detect');
      const providerErr = need('createProvider');
      if (detectErr) checks.push(detectErr);
      if (providerErr) checks.push(providerErr);
      if (detectErr || providerErr) {
        return { ok: false, checks, manifest };
      }
      break;
    }
    case 'extension': {
      const err = need('activate');
      if (err) {
        checks.push(err);
        return { ok: false, checks, manifest };
      }
      break;
    }
  }

  checks.push(pass('plugin.load', 'module loaded and shape verified'));
  return { ok: true, checks, manifest, module: def };
}
