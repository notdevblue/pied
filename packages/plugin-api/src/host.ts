/**
 * What the core hands to a plugin at construction time.
 *
 * This object is the ONLY thing a plugin may depend on from the host. Plugins
 * must never import from `@pied/core` — that coupling is what makes core
 * refactors break third-party plugins.
 */

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface SecretStore {
  /**
   * Reads a secret declared in the plugin manifest's `secrets` array.
   * Returns undefined when unset — plugins should surface that as a DoctorCheck
   * rather than throwing at construction time.
   */
  get(name: string): Promise<string | undefined>;
}

export interface PluginPaths {
  /** The project Pied is operating on. A vcs plugin needs this to find the repo. */
  readonly projectDir: string;
  /** Directory the plugin was loaded from. Read-only. */
  readonly pluginDir: string;
  /** Per-plugin writable directory for persistent state. */
  readonly dataDir: string;
  /** Per-plugin writable directory for disposable state. */
  readonly cacheDir: string;
}

export interface PluginHostApi {
  readonly logger: Logger;
  /** Values validated against the manifest's `configSchema`. */
  readonly config: Readonly<Record<string, unknown>>;
  readonly secrets: SecretStore;
  readonly paths: PluginPaths;
}
