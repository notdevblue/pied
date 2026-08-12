export { EventLog, type Clock, type EventListener, type EventLogOptions } from './eventlog.js';
export {
  applyEvent,
  emptyWorld,
  heldLeases,
  replay,
  toAgentSnapshot,
  toPlanSnapshot,
  type AgentRecord,
  type PendingRequest,
  type PlanRecord,
  type WorldState,
} from './projection.js';

export { MANIFEST_FILENAME, parseManifest, type ManifestResult } from './plugins/manifest.js';
export {
  loadPlugins,
  type FailedPlugin,
  type LoadResult,
  type LoadedPlugin,
} from './plugins/loader.js';
export {
  findProjectVcs,
  openProbeRegistry,
  type ProbeRegistry,
} from './plugins/detect.js';
export {
  PluginRegistry,
  type McpContribution,
  type PluginStatus,
  type RegistryDeps,
  type ToolContribution,
} from './plugins/registry.js';

export {
  DEFAULT_DENY_PATTERNS,
  buildGuardPolicy,
  evaluateCommand,
  evaluateWrite,
  isPathInside,
  type GuardVerdict,
} from './publish/guard.js';
export { findStaleAgents, intersects, type StaleAgent } from './publish/overlap.js';

export { Engine, EngineError, type EngineOptions } from './engine.js';
export {
  PLAN_SCHEMA,
  PlanParseError,
  parsePlan,
  parsePlanFile,
  parseTaskSpecs,
  toTaskSpecs,
  type PlanFile,
  type ProposedPlan,
  type ProposedTask,
} from './orchestrator/plan-schema.js';
export { orchestratorPrompt, type OrchestratorContext } from './orchestrator/prompt.js';
export { CommandBus, toPiedError, type BusDeps } from './bus.js';
export { runDoctor, type DoctorDeps } from './doctor/index.js';
export { runStandaloneDoctor } from './doctor/standalone.js';
// Exported for a surface that wants to say "set in the file, not in effect" next to
// a value it prints: asking the daemon is the only way to know that, and a second
// implementation of the question is a second answer waiting to disagree with this
// one.
export { askDaemonConfig, type LiveConfigState } from './doctor/daemon.js';
// The CLI and `pied doctor` both answer "is the running daemon older than the
// build" — one on stderr per command, one as a check — so the comparison lives in
// core rather than as two copies waiting to disagree.
export { newestBuildMtime, buildIsStale } from './stalebuild.js';
export { allModels, providerModels, type ProviderModels } from './models.js';
export {
  DEFAULT_CONFIG,
  EFFORTS,
  configKeyDiff,
  loadConfig,
  staleConfigKeys,
  type ConfigLoadResult,
  type Effort,
  type PiedConfig,
} from './config.js';
export {
  ConfigEditError,
  configFields,
  configGet,
  configOrigins,
  configSet,
  type ConfigOrigin,
  type ConfigScope,
  type ConfigSetResult,
  type ConfigView,
} from './config-edit.js';
export { createLogger, silentLogger, type LogLevel } from './logger.js';
export {
  bundledPluginsDir,
  configFile,
  bootstrapFile,
  daemonLogFile,
  eventLogFile,
  machineConfigFile,
  piedHome,
  pluginSearchDirs,
  projectsFile,
  setPiedHome,
} from './paths.js';
export {
  findProject,
  forgetProject,
  listProjects,
  registerProject,
  resolvePort,
  type ProjectEntry,
} from './projects.js';
export { SCHEMA_NAMES, schemaFor, type SchemaName } from './schema/index.js';
export { Daemon, ensureToken, tokenPath, type DaemonOptions } from './daemon.js';
export { createRuntime, type Runtime, type RuntimeOptions } from './runtime.js';
export { scaffold, validateId, type ScaffoldOptions, type ScaffoldResult } from './scaffold.js';
export { validatePlugin, validateAndLoad, type ValidateResult } from './validate.js';
