import { PLUGIN_API_VERSION, type PluginKind, type PluginManifest } from '@pied/plugin-api';

/**
 * Manifest validation.
 *
 * Every rejection returns a sentence a human or an AI can act on. A plugin that
 * fails to load is surfaced in `pied doctor` and the UI with this text — it is
 * never silently skipped, because a silently missing provider looks identical to
 * a provider that was never installed.
 */

export const MANIFEST_FILENAME = 'pied.plugin.json';

const KINDS: readonly PluginKind[] = ['provider', 'vcs', 'extension'];
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export type ManifestResult =
  | { readonly ok: true; readonly manifest: PluginManifest }
  | { readonly ok: false; readonly error: string };

function fail(error: string): ManifestResult {
  return { ok: false, error };
}

export function parseManifest(raw: unknown): ManifestResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail(`${MANIFEST_FILENAME} must contain a JSON object`);
  }
  const m = raw as Record<string, unknown>;

  if (typeof m['id'] !== 'string' || !ID_PATTERN.test(m['id'])) {
    return fail(
      `"id" must be a lowercase slug matching ${ID_PATTERN.source} (got ${JSON.stringify(m['id'])})`,
    );
  }
  if (typeof m['kind'] !== 'string' || !KINDS.includes(m['kind'] as PluginKind)) {
    return fail(`"kind" must be one of ${KINDS.join(' | ')} (got ${JSON.stringify(m['kind'])})`);
  }
  if (typeof m['apiVersion'] !== 'number' || !Number.isInteger(m['apiVersion'])) {
    return fail(`"apiVersion" must be an integer (got ${JSON.stringify(m['apiVersion'])})`);
  }
  if (m['apiVersion'] !== PLUGIN_API_VERSION) {
    return fail(
      `"apiVersion" is ${m['apiVersion']} but this Pied build supports ${PLUGIN_API_VERSION}. ` +
        `Update the plugin against @pied/plugin-api@${PLUGIN_API_VERSION}, or run an older Pied.`,
    );
  }
  if (typeof m['displayName'] !== 'string' || m['displayName'].length === 0) {
    return fail('"displayName" must be a non-empty string');
  }
  if (typeof m['entry'] !== 'string' || m['entry'].length === 0) {
    return fail('"entry" must be a module path relative to the plugin directory');
  }
  if (m['entry'].startsWith('/') || /^[a-zA-Z]:[\\/]/.test(m['entry'])) {
    return fail(`"entry" must be relative, not absolute (got ${JSON.stringify(m['entry'])})`);
  }
  if (
    m['configSchema'] !== undefined &&
    (typeof m['configSchema'] !== 'object' ||
      m['configSchema'] === null ||
      Array.isArray(m['configSchema']))
  ) {
    return fail('"configSchema" must be a JSON Schema object when present');
  }
  if (m['secrets'] !== undefined) {
    if (!Array.isArray(m['secrets']) || m['secrets'].some((s) => typeof s !== 'string')) {
      return fail('"secrets" must be an array of secret NAMES (never values)');
    }
  }

  return {
    ok: true,
    manifest: {
      id: m['id'],
      kind: m['kind'] as PluginKind,
      apiVersion: m['apiVersion'],
      displayName: m['displayName'],
      entry: m['entry'],
      ...(m['configSchema'] === undefined
        ? {}
        : { configSchema: m['configSchema'] as Record<string, unknown> }),
      ...(m['secrets'] === undefined ? {} : { secrets: m['secrets'] as string[] }),
    },
  };
}
