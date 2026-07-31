import type { AgentAdapter } from './agent.js';
import type { ExtensionContext } from './extension.js';
import type { PluginHostApi } from './host.js';
import type { WorkspaceProvider } from './workspace.js';

/**
 * Bump only on a breaking change to any interface in this package. The loader
 * refuses a plugin whose manifest `apiVersion` differs and reports why — it
 * never silently skips it.
 */
export const PLUGIN_API_VERSION = 1 as const;

export type PluginKind = 'provider' | 'vcs' | 'extension';

/** Shape of `pied.plugin.json`. */
export interface PluginManifest {
  readonly id: string;
  readonly kind: PluginKind;
  readonly apiVersion: number;
  readonly displayName: string;
  /** Module path relative to the plugin directory. */
  readonly entry: string;
  /** JSON Schema. Drives config validation and the settings form. */
  readonly configSchema?: Record<string, unknown>;
  /** Secret NAMES only. Values live in the OS credential store. */
  readonly secrets?: readonly string[];
}

export interface ProviderPlugin {
  readonly apiVersion: number;
  createAdapter(host: PluginHostApi): AgentAdapter;
}

export interface VcsPlugin {
  readonly apiVersion: number;
  /** Can this plugin manage the given project directory? */
  detect(dir: string): Promise<boolean>;
  createProvider(host: PluginHostApi): WorkspaceProvider;
}

export interface ExtensionPlugin {
  readonly apiVersion: number;
  activate(ctx: ExtensionContext, host: PluginHostApi): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export type AnyPlugin = ProviderPlugin | VcsPlugin | ExtensionPlugin;

/**
 * Identity helpers. They add no runtime behavior — they exist so a plugin author
 * (human or AI) gets type checking and completion on the default export without
 * writing an explicit annotation.
 */
export const defineProvider = (p: Omit<ProviderPlugin, 'apiVersion'>): ProviderPlugin => ({
  apiVersion: PLUGIN_API_VERSION,
  ...p,
});

export const defineVcs = (p: Omit<VcsPlugin, 'apiVersion'>): VcsPlugin => ({
  apiVersion: PLUGIN_API_VERSION,
  ...p,
});

export const defineExtension = (p: Omit<ExtensionPlugin, 'apiVersion'>): ExtensionPlugin => ({
  apiVersion: PLUGIN_API_VERSION,
  ...p,
});
