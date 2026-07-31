import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentAdapter,
  AgentStateEvent,
  ApprovalRequest,
  Disposable,
  DoctorCheck,
  ExtensionContext,
  ExtensionPlugin,
  Logger,
  McpScope,
  McpServerConfig,
  PluginHostApi,
  ProviderPlugin,
  PublishEvent,
  SecretStore,
  ToolDefinition,
  ToolHandler,
  VcsPlugin,
  WorkspaceProvider,
} from '@pied/plugin-api';
import type { DomainEvent } from '@pied/shared';
import type { FailedPlugin, LoadedPlugin } from './loader.js';

export interface RegistryDeps {
  readonly logger: Logger;
  readonly piedHome: string;
  readonly projectDir: string;
  /** Per-plugin config block from pied.config.json. */
  configFor(pluginId: string): Record<string, unknown>;
  /** Routed to the core approval queue — extensions cannot self-approve. */
  requestUserApproval(request: ApprovalRequest, pluginId: string): Promise<boolean>;
  emit(event: DomainEvent): void;
}

export interface McpContribution {
  readonly pluginId: string;
  readonly name: string;
  readonly config: McpServerConfig;
  readonly scope: McpScope;
}

export interface ToolContribution {
  readonly pluginId: string;
  readonly tool: ToolDefinition;
  readonly run: ToolHandler;
}

export interface PluginStatus {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly status: 'loaded' | 'failed';
  readonly reason?: string;
}

/**
 * Holds everything the loader produced and turns it into usable objects.
 *
 * Extension code runs in-process, so every call into it is wrapped. An
 * extension that throws in `activate` or in a hook is recorded and skipped; it
 * can never take the daemon down or stop other extensions from running. The
 * zero-extension boot path is covered by a test because it is the configuration
 * most users will actually run.
 */
export class PluginRegistry {
  readonly #deps: RegistryDeps;
  readonly #providers = new Map<string, { adapter: AgentAdapter; displayName: string }>();
  readonly #vcs = new Map<string, { plugin: VcsPlugin; provider: WorkspaceProvider; displayName: string }>();
  readonly #extensions = new Map<string, ExtensionPlugin>();
  readonly #statuses = new Map<string, PluginStatus>();

  readonly #mcpServers: McpContribution[] = [];
  readonly #orchestratorTools: ToolContribution[] = [];
  readonly #doctorChecks: { pluginId: string; run: () => Promise<readonly DoctorCheck[]> }[] = [];
  readonly #stateChangeHooks: { pluginId: string; fn: (e: AgentStateEvent) => void }[] = [];
  readonly #publishedHooks: { pluginId: string; fn: (e: PublishEvent) => void }[] = [];

  constructor(deps: RegistryDeps) {
    this.#deps = deps;
  }

  async init(loaded: readonly LoadedPlugin[], failed: readonly FailedPlugin[]): Promise<void> {
    for (const f of failed) {
      this.#statuses.set(f.id, {
        id: f.id,
        kind: 'unknown',
        displayName: f.id,
        status: 'failed',
        reason: f.reason,
      });
      this.#deps.logger.warn(`plugin ${f.id} failed to load`, { dir: f.dir, reason: f.reason });
      this.#deps.emit({ type: 'plugin.failed', pluginId: f.id, dir: f.dir, reason: f.reason });
    }

    for (const p of loaded) {
      try {
        await this.#activate(p);
        this.#statuses.set(p.id, {
          id: p.id,
          kind: p.manifest.kind,
          displayName: p.manifest.displayName,
          status: 'loaded',
        });
        this.#deps.emit({
          type: 'plugin.loaded',
          pluginId: p.id,
          kind: p.manifest.kind,
          displayName: p.manifest.displayName,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.#statuses.set(p.id, {
          id: p.id,
          kind: p.manifest.kind,
          displayName: p.manifest.displayName,
          status: 'failed',
          reason,
        });
        this.#deps.logger.warn(`plugin ${p.id} failed to activate`, { reason });
        this.#deps.emit({ type: 'plugin.failed', pluginId: p.id, dir: p.dir, reason });
      }
    }
  }

  async #activate(p: LoadedPlugin): Promise<void> {
    const host = this.#hostApi(p);
    switch (p.manifest.kind) {
      case 'provider': {
        const adapter = (p.module as ProviderPlugin).createAdapter(host);
        this.#providers.set(p.id, { adapter, displayName: p.manifest.displayName });
        break;
      }
      case 'vcs': {
        const plugin = p.module as VcsPlugin;
        const provider = plugin.createProvider(host);
        this.#vcs.set(p.id, { plugin, provider, displayName: p.manifest.displayName });
        break;
      }
      case 'extension': {
        const ext = p.module as ExtensionPlugin;
        await ext.activate(this.#extensionContext(p.id), host);
        this.#extensions.set(p.id, ext);
        break;
      }
    }
  }

  #hostApi(p: LoadedPlugin): PluginHostApi {
    const dataDir = join(this.#deps.piedHome, 'plugin-data', p.id);
    const cacheDir = join(this.#deps.piedHome, 'cache', p.id);
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });

    const declared = new Set(p.manifest.secrets ?? []);
    const secrets: SecretStore = {
      async get(name) {
        // Phase 1 reads the process environment. A manifest that did not declare
        // the name gets undefined, so a plugin cannot fish for unrelated secrets.
        if (!declared.has(name)) return undefined;
        return process.env[name];
      },
    };

    return {
      logger: prefixLogger(this.#deps.logger, p.id),
      config: this.#deps.configFor(p.id),
      secrets,
      paths: { projectDir: this.#deps.projectDir, pluginDir: p.dir, dataDir, cacheDir },
    };
  }

  #extensionContext(pluginId: string): ExtensionContext {
    const self = this;
    return {
      registerMcpServer(name: string, config: McpServerConfig, scope: McpScope): Disposable {
        const entry: McpContribution = { pluginId, name, config, scope };
        self.#mcpServers.push(entry);
        return {
          dispose() {
            const i = self.#mcpServers.indexOf(entry);
            if (i >= 0) self.#mcpServers.splice(i, 1);
          },
        };
      },
      registerOrchestratorTool(tool: ToolDefinition, run: ToolHandler): Disposable {
        const entry: ToolContribution = { pluginId, tool, run };
        self.#orchestratorTools.push(entry);
        return {
          dispose() {
            const i = self.#orchestratorTools.indexOf(entry);
            if (i >= 0) self.#orchestratorTools.splice(i, 1);
          },
        };
      },
      onAgentStateChange(fn: (e: AgentStateEvent) => void): Disposable {
        const entry = { pluginId, fn };
        self.#stateChangeHooks.push(entry);
        return {
          dispose() {
            const i = self.#stateChangeHooks.indexOf(entry);
            if (i >= 0) self.#stateChangeHooks.splice(i, 1);
          },
        };
      },
      onPublished(fn: (e: PublishEvent) => void): Disposable {
        const entry = { pluginId, fn };
        self.#publishedHooks.push(entry);
        return {
          dispose() {
            const i = self.#publishedHooks.indexOf(entry);
            if (i >= 0) self.#publishedHooks.splice(i, 1);
          },
        };
      },
      registerDoctorCheck(run: () => Promise<readonly DoctorCheck[]>): Disposable {
        const entry = { pluginId, run };
        self.#doctorChecks.push(entry);
        return {
          dispose() {
            const i = self.#doctorChecks.indexOf(entry);
            if (i >= 0) self.#doctorChecks.splice(i, 1);
          },
        };
      },
      requestUserApproval(request: ApprovalRequest): Promise<boolean> {
        // The plugin id is supplied by the registry, not by the caller, so an
        // extension cannot request an approval in another plugin's name.
        return self.#deps.requestUserApproval(request, pluginId);
      },
    };
  }

  /**
   * Run every extension's health check.
   *
   * A throwing check becomes a failed check rather than taking the whole report
   * down — `pied doctor` has to stay usable precisely when something is broken.
   */
  async doctorChecks(): Promise<DoctorCheck[]> {
    const results = await Promise.allSettled(this.#doctorChecks.map(async (c) => c.run()));
    const out: DoctorCheck[] = [];
    results.forEach((r, i) => {
      const pluginId = this.#doctorChecks[i]?.pluginId ?? 'unknown';
      if (r.status === 'fulfilled') {
        out.push(...r.value);
      } else {
        out.push({
          id: `plugin.${pluginId}.doctor`,
          status: 'fail',
          detail: `health check threw: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
          fix: { command: 'pied plugin list --json', automatable: true },
        });
      }
    });
    return out;
  }

  provider(id: string): AgentAdapter | undefined {
    return this.#providers.get(id)?.adapter;
  }

  providerIds(): string[] {
    return [...this.#providers.keys()];
  }

  vcsProvider(id: string): WorkspaceProvider | undefined {
    return this.#vcs.get(id)?.provider;
  }

  /** First vcs plugin (in load order) that claims the directory. */
  async detectVcs(dir: string): Promise<{ id: string; provider: WorkspaceProvider } | undefined> {
    for (const [id, entry] of this.#vcs) {
      try {
        if (await entry.plugin.detect(dir)) return { id, provider: entry.provider };
      } catch (err) {
        this.#deps.logger.warn(`vcs ${id} detect() threw`, {
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return undefined;
  }

  statuses(): PluginStatus[] {
    return [...this.#statuses.values()];
  }

  mcpServers(scope: McpScope): McpContribution[] {
    return this.#mcpServers.filter((m) => m.scope === scope || m.scope === 'both');
  }

  orchestratorTools(): ToolContribution[] {
    return [...this.#orchestratorTools];
  }

  /** Hook fan-out. One throwing extension must not block the others. */
  async notifyStateChange(e: AgentStateEvent): Promise<void> {
    await this.#fanOut(this.#stateChangeHooks, e);
  }

  async notifyPublished(e: PublishEvent): Promise<void> {
    await this.#fanOut(this.#publishedHooks, e);
  }

  async #fanOut<T>(hooks: { pluginId: string; fn: (e: T) => void }[], payload: T): Promise<void> {
    const results = await Promise.allSettled(hooks.map(async (h) => h.fn(payload)));
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        this.#deps.logger.warn(`extension hook threw`, {
          plugin: hooks[i]?.pluginId ?? 'unknown',
          reason: r.reason instanceof Error ? r.reason.message : String(r.reason),
        });
      }
    });
  }

  async dispose(): Promise<void> {
    for (const [id, ext] of this.#extensions) {
      try {
        await ext.deactivate?.();
      } catch (err) {
        this.#deps.logger.warn(`plugin ${id} deactivate threw`, {
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.#extensions.clear();
  }
}

function prefixLogger(base: Logger, id: string): Logger {
  const tag = `[${id}]`;
  return {
    debug: (m, meta) => base.debug(`${tag} ${m}`, meta),
    info: (m, meta) => base.info(`${tag} ${m}`, meta),
    warn: (m, meta) => base.warn(`${tag} ${m}`, meta),
    error: (m, meta) => base.error(`${tag} ${m}`, meta),
  };
}
