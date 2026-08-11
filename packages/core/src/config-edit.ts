import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_CONFIG, loadConfig } from './config.js';
import { configFile, machineConfigFile, pluginSearchDirs } from './paths.js';
import { MANIFEST_FILENAME } from './plugins/manifest.js';
import { schemaFor } from './schema/index.js';

/**
 * Reading and writing `pied.config.json` by dotted path.
 *
 * `pied doctor` hands out `pied config set <path> <value>` as a fix command, so
 * this has to exist and has to accept exactly the paths doctor names — a fix
 * command that does not run turns the diagnose/fix loop into a dead end.
 *
 * Edits are validated against the same schema `pied schema config` prints, so a
 * typo is refused with the list of valid keys rather than written to disk and
 * silently ignored at load time.
 */

export class ConfigEditError extends Error {
  readonly hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    if (hint !== undefined) this.hint = hint;
  }
}

interface FieldSpec {
  readonly type: 'string' | 'boolean' | 'integer' | 'string[]';
  readonly description?: string;
  /**
   * Allowed values, when the schema names them.
   *
   * Checked here rather than only at load time: `loadConfig` falls back to a
   * default and adds a warning, so without this `pied config set logLevel
   * verbose` would report success, change nothing observable, and turn up two
   * commands later as a doctor warning about a file the user thought was right.
   */
  readonly enum?: readonly string[];
}

function fieldSpec(spec: Record<string, unknown>): FieldSpec | undefined {
  const type = spec['type'];
  // `string[]` is a list of strings and nothing else. A general array type
  // would mean guessing what the elements are from a value typed at a shell
  // prompt; the only lists in the config are permission patterns.
  if (type === 'array') {
    const items = spec['items'];
    if (typeof items !== 'object' || items === null) return undefined;
    if ((items as Record<string, unknown>)['type'] !== 'string') return undefined;
    return {
      type: 'string[]',
      ...(typeof spec['description'] === 'string' ? { description: spec['description'] } : {}),
    };
  }
  if (type !== 'string' && type !== 'boolean' && type !== 'integer') return undefined;
  const values = spec['enum'];
  return {
    type,
    ...(typeof spec['description'] === 'string' ? { description: spec['description'] } : {}),
    ...(Array.isArray(values) && values.every((v) => typeof v === 'string')
      ? { enum: values as string[] }
      : {}),
  };
}

/**
 * Plugin option paths, read straight from the manifests.
 *
 * Only the JSON files are read — no plugin code is imported — so this stays
 * usable from `pied config`, which must work with no daemon and before anything
 * has been loaded. Without it, `plugins.p4.poolRoot` (which `pied doctor` hands
 * out as a fix) would be rejected as an unknown setting.
 */
function pluginFields(searchDirs: readonly string[]): Map<string, FieldSpec> {
  const out = new Map<string, FieldSpec>();
  for (const searchDir of searchDirs) {
    let entries: string[];
    try {
      entries = readdirSync(searchDir);
    } catch {
      continue;
    }
    for (const name of entries) {
      let manifest: Record<string, unknown>;
      try {
        manifest = JSON.parse(
          readFileSync(join(searchDir, name, MANIFEST_FILENAME), 'utf8'),
        ) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = manifest['id'];
      const schema = manifest['configSchema'];
      if (typeof id !== 'string' || typeof schema !== 'object' || schema === null) continue;
      for (const [key, spec] of flatten(schema as Record<string, unknown>, '')) {
        out.set(`plugins.${id}.${key}`, spec);
      }
    }
  }
  return out;
}

function flatten(node: Record<string, unknown>, prefix: string): Map<string, FieldSpec> {
  const out = new Map<string, FieldSpec>();
  const props = node['properties'];
  if (typeof props !== 'object' || props === null) return out;
  for (const [key, raw] of Object.entries(props as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const spec = raw as Record<string, unknown>;
    const path = prefix ? `${prefix}.${key}` : key;
    if (spec['type'] === 'object') {
      for (const [k, v] of flatten(spec, path)) out.set(k, v);
      continue;
    }
    const field = fieldSpec(spec);
    if (field) out.set(path, field);
  }
  return out;
}

/** Flatten the config JSON Schema into the dotted paths a user can set. */
export function configFields(projectDir?: string): Map<string, FieldSpec> {
  const out = new Map<string, FieldSpec>();
  const walk = (node: unknown, prefix: string): void => {
    if (typeof node !== 'object' || node === null) return;
    const props = (node as { properties?: unknown }).properties;
    if (typeof props !== 'object' || props === null) return;
    for (const [key, raw] of Object.entries(props as Record<string, unknown>)) {
      if (typeof raw !== 'object' || raw === null) continue;
      const spec = raw as Record<string, unknown>;
      const path = prefix ? `${prefix}.${key}` : key;
      if (spec['type'] === 'object') {
        walk(spec, path);
        continue;
      }
      const field = fieldSpec(spec);
      if (field) out.set(path, field);
    }
  };
  walk(schemaFor('config'), '');
  if (projectDir !== undefined) {
    for (const [k, v] of pluginFields(pluginSearchDirs(projectDir))) out.set(k, v);
  }
  return out;
}

function parseValue(
  raw: string,
  spec: FieldSpec,
  path: string,
): string | boolean | number | string[] {
  switch (spec.type) {
    // JSON, not a comma-split: these hold glob patterns, and a pattern is
    // allowed to contain a comma. `[]` is the common case — it is what `doctor`
    // hands out to turn a permission list back off.
    case 'string[]': {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new ConfigEditError(
          `"${path}" is a list of strings; got ${JSON.stringify(raw)}`,
          'Write it as JSON: ["npm run *", "git status"], or [] to clear it.',
        );
      }
      if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string')) {
        throw new ConfigEditError(`"${path}" is a list of strings; got ${JSON.stringify(raw)}`);
      }
      return parsed as string[];
    }
    case 'boolean':
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      throw new ConfigEditError(`"${path}" is a boolean; got ${JSON.stringify(raw)}`);
    case 'integer': {
      const n = Number.parseInt(raw, 10);
      if (!Number.isInteger(n) || String(n) !== raw.trim()) {
        throw new ConfigEditError(`"${path}" is an integer; got ${JSON.stringify(raw)}`);
      }
      return n;
    }
    case 'string':
      if (spec.enum && !spec.enum.includes(raw)) {
        throw new ConfigEditError(
          `"${path}" must be one of ${spec.enum.join(' | ')}; got ${JSON.stringify(raw)}`,
        );
      }
      return raw;
  }
}

function readRawConfig(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable: start from an empty object rather than refusing —
    // `pied config set` on a fresh clone is the common case.
  }
  return {};
}

export interface ConfigSetResult {
  readonly path: string;
  readonly value: string | boolean | number | readonly string[];
  readonly file: string;
}

/**
 * `scope` decides which layer is written, not which is read.
 *
 * The machine layer is where "pick a model once" lands; a project's own file
 * still overrides it. Everything the first-run screen writes is reachable this
 * way, which is what keeps that screen from being the only path to a working
 * setup.
 */
export type ConfigScope = 'project' | 'machine';

export function configSet(
  projectDir: string,
  path: string,
  rawValue: string,
  scope: ConfigScope = 'project',
): ConfigSetResult {
  const fields = configFields(projectDir);
  const spec = fields.get(path);
  if (!spec) {
    throw new ConfigEditError(
      `unknown setting "${path}"`,
      `Valid settings: ${[...fields.keys()].join(', ')}`,
    );
  }

  const value = parseValue(rawValue, spec, path);
  const file = scope === 'machine' ? machineConfigFile() : configFile(projectDir);
  const root = readRawConfig(file);

  // Walk the dotted path, creating intermediate objects. A non-object in the way
  // is replaced rather than merged into — a scalar where a section belongs is
  // already broken config.
  const segments = path.split('.');
  let cursor: Record<string, unknown> = root;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]!] = value;

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  return { path, value, file };
}

/**
 * Which layer actually names a setting.
 *
 * Presence in a layer, deliberately not a diff against the layer below. A project
 * file that sets `plugins.gitlab.*` to the values they would have had anyway is
 * indistinguishable from a file that never mentions them, and that is exactly the
 * misreading this answers: a config batch a running daemon never saw looked
 * applied, because the behaviour it produced was the default's. `configKeyDiff`
 * is the tempting reuse here and would report that case as `default`.
 *
 * `unknown` when a layer exists and could not be parsed. Every setting it holds
 * has fallen through to the layer below, so naming one would be a guess —
 * `loadConfig` reports that as a warning and `staleConfigKeys` answers
 * `undefined` for the same reason. Provenance that was not established must not
 * be reported as established.
 */
export type ConfigOrigin = 'default' | 'machine' | 'project' | 'unknown';

export function configOrigins(
  projectDir: string,
  paths: readonly string[],
): Map<string, ConfigOrigin> {
  const out = new Map<string, ConfigOrigin>();
  if (loadConfig(projectDir).malformed) {
    for (const path of paths) out.set(path, 'unknown');
    return out;
  }
  const project = readRawConfig(configFile(projectDir));
  const machine = readRawConfig(machineConfigFile());
  for (const path of paths) {
    out.set(path, named(project, path) ? 'project' : named(machine, path) ? 'machine' : 'default');
  }
  return out;
}

/** Does this raw layer mention the dotted path at all, whatever its value is. */
function named(root: Record<string, unknown>, path: string): boolean {
  const segments = path.split('.');
  let cursor: unknown = root;
  for (const segment of segments.slice(0, -1)) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return false;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return false;
  return segments[segments.length - 1]! in cursor;
}

export interface ConfigView {
  readonly file: string;
  readonly exists: boolean;
  /** Effective values, defaults included. */
  readonly effective: Record<string, unknown>;
  readonly warnings: readonly string[];
}

export function configGet(projectDir: string, path?: string): ConfigView | unknown {
  const { config, warnings, path: file, exists } = loadConfig(projectDir);

  if (path !== undefined) {
    const fields = configFields(projectDir);
    if (!fields.has(path)) {
      throw new ConfigEditError(
        `unknown setting "${path}"`,
        `Valid settings: ${[...fields.keys()].join(', ')}`,
      );
    }
    // Plugin blocks are passed through untyped by loadConfig, so read them from
    // the parsed config rather than the typed top-level fields.
    let cursor: unknown = path.startsWith('plugins.') ? { plugins: config.plugins } : config;
    for (const segment of path.split('.')) {
      if (typeof cursor !== 'object' || cursor === null) return undefined;
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    return cursor;
  }

  return {
    file,
    exists,
    effective: { ...DEFAULT_CONFIG, ...config } as unknown as Record<string, unknown>,
    warnings,
  };
}
