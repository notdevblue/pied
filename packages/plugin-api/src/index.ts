/**
 * @pied/plugin-api — the only package a Pied plugin depends on.
 *
 * Three plugin kinds share one loader and one manifest format:
 *   provider  — runs a coding agent   (claude, codex, ollama)
 *   vcs       — isolates a workspace and publishes   (git, p4)
 *   extension — optional extra capability   (sentry, slack)
 *
 * Bundled plugins under packages/plugins/* use this exact contract, so they
 * double as the reference implementation and as a regression test for it.
 */

export type { DoctorCheck, DoctorFix, DoctorReport, DoctorStatus } from './doctor.js';
export type { Logger, PluginHostApi, PluginPaths, SecretStore } from './host.js';
export type {
  AgentAdapter,
  AgentCapabilities,
  AgentEvent,
  AgentSession,
  AgentSpec,
  GuardPolicy,
  HostTool,
  ProbeResult,
  Usage,
  UserResponse,
} from './agent.js';
export type {
  PublishResult,
  ReleaseReason,
  SetupResult,
  SetupStep,
  Workspace,
  WorkspaceCapacity,
  WorkspaceProvider,
} from './workspace.js';
export type {
  AgentStateEvent,
  ApprovalRequest,
  Disposable,
  ExtensionContext,
  McpScope,
  McpServerConfig,
  PublishEvent,
  ToolDefinition,
  ToolHandler,
} from './extension.js';
export type {
  AnyPlugin,
  ExtensionPlugin,
  PluginKind,
  PluginManifest,
  ProviderPlugin,
  VcsPlugin,
} from './plugin.js';
export { PLUGIN_API_VERSION, defineExtension, defineProvider, defineVcs } from './plugin.js';
