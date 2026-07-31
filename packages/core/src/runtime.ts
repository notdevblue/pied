import type { Logger } from '@pied/plugin-api';
import { CommandBus } from './bus.js';
import { loadConfig, type PiedConfig } from './config.js';
import { Engine } from './engine.js';
import { EventLog } from './eventlog.js';
import { createLogger } from './logger.js';
import { eventLogFile, piedHome, pluginSearchDirs } from './paths.js';
import { loadPlugins } from './plugins/loader.js';
import { PluginRegistry } from './plugins/registry.js';

export interface RuntimeOptions {
  readonly projectDir: string;
  readonly logger?: Logger;
  /** Override the sqlite path. Tests pass ':memory:'. */
  readonly eventLogPath?: string;
  /** Override plugin search paths. Tests point this at a fixture directory. */
  readonly pluginDirs?: readonly string[];
}

export interface Runtime {
  readonly projectDir: string;
  readonly engine: Engine;
  readonly bus: CommandBus;
  readonly registry: PluginRegistry;
  readonly log: EventLog;
  readonly config: PiedConfig;
  readonly configWarnings: readonly string[];
  readonly logger: Logger;
  dispose(): Promise<void>;
}

/**
 * Assembles the core once, for every entry point.
 *
 * The daemon, the CLI's one-shot commands, the MCP server, and the tests all go
 * through here, so none of them can accidentally construct a differently-wired
 * engine.
 */
export async function createRuntime(opts: RuntimeOptions): Promise<Runtime> {
  const { config, warnings } = loadConfig(opts.projectDir);
  const logger = opts.logger ?? createLogger(config.logLevel);

  const log = new EventLog({ file: opts.eventLogPath ?? eventLogFile(opts.projectDir) });

  // The registry needs the engine (for approval routing) and the engine needs
  // the registry (for providers). Break the cycle with a late-bound reference:
  // nothing calls through it until after both exist.
  let engineRef: Engine | undefined;

  const registry = new PluginRegistry({
    logger,
    piedHome: piedHome(),
    projectDir: opts.projectDir,
    configFor: (id) => config.plugins[id] ?? {},
    requestUserApproval: async (req, pluginId) => {
      if (!engineRef) return false;
      return engineRef.requestUserApproval(req, pluginId);
    },
    emit: (event) => {
      log.append(event);
    },
  });

  const searchDirs = opts.pluginDirs ?? pluginSearchDirs(opts.projectDir);
  const { loaded, failed } = await loadPlugins(searchDirs);
  await registry.init(loaded, failed);

  const engine = new Engine({
    projectDir: opts.projectDir,
    eventLog: log,
    registry,
    config,
    logger,
    pluginDirs: searchDirs,
  });
  engineRef = engine;
  await engine.init();

  const bus = new CommandBus(engine, config);

  return {
    projectDir: opts.projectDir,
    engine,
    bus,
    registry,
    log,
    config,
    configWarnings: warnings,
    logger,
    async dispose() {
      await engine.shutdown();
      log.close();
    },
  };
}
