import { readFileSync } from 'node:fs';
import { DEFAULT_PORT } from '@pied/shared';
import { configFile } from './paths.js';

/**
 * Declarative configuration. Everything Pied needs can be set here, so an agent
 * can provision a machine by writing one file — no interactive prompt anywhere
 * in the setup path.
 */
export interface PiedConfig {
  readonly port: number;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly mcp: {
    /**
     * Lets MCP call `agent.dispatch` directly instead of only proposing a plan.
     * Off by default and reported as a warning by `pied doctor`: the proposal
     * gate is what stops an external AI from unilaterally spending tokens and
     * taking workspace leases.
     */
    readonly allowDirectDispatch: boolean;
  };
  readonly autoPublish: {
    /**
     * Bypasses the human publish approval. Off by default and warned about.
     * Turning this on gives up the one invariant the guard design protects.
     */
    readonly enabled: boolean;
  };
  readonly plugins: Readonly<Record<string, Record<string, unknown>>>;
}

export const DEFAULT_CONFIG: PiedConfig = {
  port: DEFAULT_PORT,
  mcp: { allowDirectDispatch: false },
  autoPublish: { enabled: false },
  plugins: {},
};

export interface ConfigLoadResult {
  readonly config: PiedConfig;
  /** Non-fatal problems: unknown keys, wrong types. Surfaced by `pied doctor`. */
  readonly warnings: readonly string[];
  readonly path: string;
  readonly exists: boolean;
}

export function loadConfig(projectDir: string): ConfigLoadResult {
  const path = configFile(projectDir);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { config: DEFAULT_CONFIG, warnings: [], path, exists: false };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      config: DEFAULT_CONFIG,
      warnings: [`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)}); using defaults`],
      path,
      exists: true,
    };
  }

  const warnings: string[] = [];
  const o = (raw ?? {}) as Record<string, unknown>;

  const num = (v: unknown, fallback: number, key: string): number => {
    if (v === undefined) return fallback;
    if (typeof v === 'number' && Number.isInteger(v)) return v;
    warnings.push(`"${key}" must be an integer; using ${fallback}`);
    return fallback;
  };
  const bool = (v: unknown, fallback: boolean, key: string): boolean => {
    if (v === undefined) return fallback;
    if (typeof v === 'boolean') return v;
    warnings.push(`"${key}" must be a boolean; using ${fallback}`);
    return fallback;
  };
  const str = (v: unknown, key: string): string | undefined => {
    if (v === undefined) return undefined;
    if (typeof v === 'string') return v;
    warnings.push(`"${key}" must be a string; ignoring`);
    return undefined;
  };

  const mcpRaw = (o['mcp'] ?? {}) as Record<string, unknown>;
  const autoRaw = (o['autoPublish'] ?? {}) as Record<string, unknown>;
  const pluginsRaw = o['plugins'];
  let plugins: Record<string, Record<string, unknown>> = {};
  if (pluginsRaw !== undefined) {
    if (typeof pluginsRaw === 'object' && pluginsRaw !== null && !Array.isArray(pluginsRaw)) {
      plugins = pluginsRaw as Record<string, Record<string, unknown>>;
    } else {
      warnings.push('"plugins" must be an object keyed by plugin id; ignoring');
    }
  }

  const defaultProvider = str(o['defaultProvider'], 'defaultProvider');
  const defaultModel = str(o['defaultModel'], 'defaultModel');

  return {
    config: {
      port: num(o['port'], DEFAULT_CONFIG.port, 'port'),
      ...(defaultProvider === undefined ? {} : { defaultProvider }),
      ...(defaultModel === undefined ? {} : { defaultModel }),
      mcp: {
        allowDirectDispatch: bool(mcpRaw['allowDirectDispatch'], false, 'mcp.allowDirectDispatch'),
      },
      autoPublish: { enabled: bool(autoRaw['enabled'], false, 'autoPublish.enabled') },
      plugins,
    },
    warnings,
    path,
    exists: true,
  };
}
