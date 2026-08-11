import { readFileSync } from 'node:fs';
import { DEFAULT_PORT } from '@pied/shared';
import type { LogLevel } from './logger.js';
import { configFile, machineConfigFile } from './paths.js';

/**
 * Declarative configuration. Everything Pied needs can be set here, so an agent
 * can provision a machine by writing one file — no interactive prompt anywhere
 * in the setup path.
 */
/**
 * How hard the provider should think.
 *
 * Claude Code takes `--effort low|medium|high|xhigh|max`, and it is the one
 * knob worth exposing that is not the model: the same model at `low` and at
 * `max` is a different tool. A provider that has no such notion ignores it.
 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface PiedConfig {
  readonly port: number;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly defaultEffort?: Effort;
  /**
   * How much the daemon writes to its log.
   *
   * An auto-started daemon is detached and has no terminal, so that file is the
   * only account of what it did — and it was fixed at `info`, which meant the
   * one thing you cannot do while diagnosing a daemon that misbehaves in the
   * background is ask it for more detail.
   */
  readonly logLevel: LogLevel;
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
  readonly agent: {
    /**
     * Bash commands that may run without stopping for a person.
     *
     * Globs (`*`, `?`), anchored, matched against the whole command. Empty by
     * default and reported by `pied doctor` when it is not, because it is the
     * operator pre-committing decisions they will not see again. `autoallow.ts`
     * documents the four rules that stand between a pattern and a command —
     * chief among them that a chained or quoted command is never eligible, so
     * `npm run *` cannot be stretched into `npm run test && git push`.
     */
    readonly autoAllow: readonly string[];
    /**
     * Commands that must reach a person even when `autoAllow` matches.
     *
     * Narrowing beats widening, so this is what makes `autoAllow: ["*"]` a
     * sensible thing to write: let the ordinary work through, and name the
     * handful of shapes worth stopping for. Nothing can override it — not a
     * broader pattern, not the screener.
     */
    readonly alwaysAsk: readonly string[];
    /**
     * A model's opinion on the commands the rules left undecided.
     *
     * Off by default and warned about, like every other switch that moves a
     * decision away from a person. It can only ever answer what `applyRules`
     * returns as `undecided` — never a chained command, never one the publish
     * guard denied, never one named in `alwaysAsk` — so the rules bound what it
     * can reach, and every failure of it costs a prompt rather than a command.
     * See `screen.ts`.
     */
    /**
     * A second reading of a finished change, before a person is asked to
     * publish it. Advisory only — it annotates, it never blocks.
     *
     * On by default, unlike every other switch here, because it is the only
     * one that cannot make anything worse: it has no authority, and failing
     * silently leaves the work exactly where it would have been. It is here at
     * all because `validateCommand` passed a package that was never referenced
     * from the build and therefore never compiled.
     */
    readonly review: {
      readonly enabled: boolean;
      readonly model?: string;
    };
    readonly screen: {
      readonly enabled: boolean;
      /** Usually a smaller model than the workers': it reads one line. */
      readonly model?: string;
    };
  };
  readonly workspace: {
    /**
     * Command run in a fresh agent workspace before the agent starts.
     *
     * A checkout is not a buildable tree — `node_modules`, a venv, `obj/`, and
     * every other untracked artifact are missing, so without this an agent can
     * edit code but cannot compile or test what it wrote. `npm ci`, `uv sync`,
     * `dotnet restore`, whatever this project needs.
     *
     * Unset by default: only the user knows how their project builds, and
     * guessing either burns minutes per dispatch or does nothing useful.
     * `pied doctor` warns when a project looks like it needs one.
     */
    readonly setup?: string;
    /** Its own budget — a cold dependency cache blows past any general timeout. */
    readonly setupTimeoutMs: number;
  };
  readonly plugins: Readonly<Record<string, Record<string, unknown>>>;
}

const DEFAULT_SETUP_TIMEOUT_MS = 15 * 60 * 1000;

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

export const DEFAULT_CONFIG: PiedConfig = {
  port: DEFAULT_PORT,
  logLevel: 'info',
  mcp: { allowDirectDispatch: false },
  autoPublish: { enabled: false },
  agent: { autoAllow: [], alwaysAsk: [], review: { enabled: true }, screen: { enabled: false } },
  workspace: { setupTimeoutMs: DEFAULT_SETUP_TIMEOUT_MS },
  plugins: {},
};

export interface ConfigLoadResult {
  readonly config: PiedConfig;
  /** Non-fatal problems: unknown keys, wrong types. Surfaced by `pied doctor`. */
  readonly warnings: readonly string[];
  /** The project's own file, whether or not it is there. */
  readonly path: string;
  readonly exists: boolean;
  /** The machine layer underneath it. */
  readonly machinePath: string;
  /**
   * A layer is there and could not be parsed, so every setting it held has
   * fallen back to the layer underneath.
   *
   * The warning says so, but a caller that compares two loads needs to know it
   * without reading prose: a file caught mid-write reads as "every key in it
   * reverted", which is a large and entirely wrong answer.
   */
  readonly malformed: boolean;
}

/**
 * Three layers: built-in defaults, then the machine, then the project.
 *
 * The machine layer exists so "pick a model once" means once. A project that
 * disagrees says so in its own file and wins, which is the same direction the
 * plugin search path resolves in — later and more specific overrides earlier.
 */
export function loadConfig(projectDir: string): ConfigLoadResult {
  const machinePath = machineConfigFile();
  const machine = readLayer(machinePath);
  const projectPath = configFile(projectDir);
  const project = readLayer(projectPath);

  const warnings = [...machine.warnings, ...project.warnings];
  const withMachine = merge(DEFAULT_CONFIG, machine.raw, warnings, 'machine');
  const config = merge(withMachine, project.raw, warnings, 'project');

  return {
    config,
    warnings,
    path: projectPath,
    exists: project.exists,
    machinePath,
    malformed: machine.malformed || project.malformed,
  };
}

/**
 * Which settings two configurations disagree about, as dotted paths.
 *
 * Both sides' keys are unioned at every level. `PiedConfig` spreads its optional
 * settings in conditionally, so a `workspace.setup` that is set on disk and
 * absent from a running daemon's snapshot exists on one side only — and that is
 * the exact shape of the failure this was written for. Walking one side's keys
 * would report nothing.
 *
 * An array is one value rather than a path per element: `agent.autoAllow` is
 * what a person edits, and `agent.autoAllow.3` would bury that in a report.
 */
export function configKeyDiff(a: PiedConfig, b: PiedConfig): string[] {
  const out: string[] = [];
  diffInto(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>, '', out);
  return out.sort();
}

function diffInto(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  prefix: string,
  out: string[],
): void {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    const av = a[key];
    const bv = b[key];
    // `plugins.<id>.<key>` is reached this way; the nesting is not fixed, so the
    // walk is by shape rather than by a list of known paths.
    if (isPlainObject(av) && isPlainObject(bv)) {
      diffInto(av, bv, path, out);
    } else if (JSON.stringify(av ?? null) !== JSON.stringify(bv ?? null)) {
      out.push(path);
    }
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * What a live process is honouring, against what the file says now.
 *
 * A daemon holds the configuration it was started with; `pied config set` writes
 * the file and cannot reach into it. So `config get` and `doctor` — both reading
 * the file — agreed a setting was in effect while the daemon that would act on
 * it had never seen the value, and the diagnose→fix loop reported itself
 * complete. Answered against the disk here and now, because the file is the side
 * that moved.
 *
 * `undefined` is "cannot tell", which is a third answer from "nothing differs":
 * an unparseable layer would make every key it holds look reverted. `doctor`
 * already reports that as `config.warning`, and a spurious diff would bury it.
 */
export function staleConfigKeys(live: PiedConfig, projectDir: string): string[] | undefined {
  const onDisk = loadConfig(projectDir);
  return onDisk.malformed ? undefined : configKeyDiff(live, onDisk.config);
}

interface Layer {
  readonly raw: Record<string, unknown>;
  readonly exists: boolean;
  readonly warnings: readonly string[];
  readonly malformed: boolean;
}

function readLayer(path: string): Layer {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { raw: {}, exists: false, warnings: [], malformed: false };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return {
      raw: (parsed ?? {}) as Record<string, unknown>,
      exists: true,
      warnings: [],
      malformed: false,
    };
  } catch (err) {
    return {
      raw: {},
      exists: true,
      malformed: true,
      warnings: [
        `${path} is not valid JSON (${err instanceof Error ? err.message : String(err)}); ignoring it`,
      ],
    };
  }
}

/** Everything absent from `o` is taken from `base`, which is what layering means. */
function merge(
  base: PiedConfig,
  o: Record<string, unknown>,
  warnings: string[],
  where: string,
): PiedConfig {

  const num = (v: unknown, fallback: number, key: string): number => {
    if (v === undefined) return fallback;
    if (typeof v === 'number' && Number.isInteger(v)) return v;
    warnings.push(`${where}: "${key}" must be an integer; using ${fallback}`);
    return fallback;
  };
  const bool = (v: unknown, fallback: boolean, key: string): boolean => {
    if (v === undefined) return fallback;
    if (typeof v === 'boolean') return v;
    warnings.push(`${where}: "${key}" must be a boolean; using ${fallback}`);
    return fallback;
  };
  const str = (v: unknown, fallback: string | undefined, key: string): string | undefined => {
    if (v === undefined) return fallback;
    if (typeof v === 'string') return v;
    warnings.push(`${where}: "${key}" must be a string; ignoring`);
    return fallback;
  };
  const level = (v: unknown, fallback: LogLevel, key: string): LogLevel => {
    if (v === undefined) return fallback;
    if (typeof v === 'string' && LOG_LEVELS.includes(v as LogLevel)) return v as LogLevel;
    warnings.push(`${where}: "${key}" must be one of ${LOG_LEVELS.join(' | ')}; using ${fallback}`);
    return fallback;
  };
  const effort = (v: unknown, fallback: Effort | undefined, key: string): Effort | undefined => {
    if (v === undefined) return fallback;
    if (typeof v === 'string' && EFFORTS.includes(v as Effort)) return v as Effort;
    warnings.push(`${where}: "${key}" must be one of ${EFFORTS.join(' | ')}; ignoring`);
    return fallback;
  };

  const strList = (v: unknown, fallback: readonly string[], key: string): readonly string[] => {
    if (v === undefined) return fallback;
    if (Array.isArray(v) && v.every((e) => typeof e === 'string')) return v as string[];
    warnings.push(`${where}: "${key}" must be an array of strings; ignoring`);
    return fallback;
  };

  const mcpRaw = (o['mcp'] ?? {}) as Record<string, unknown>;
  const autoRaw = (o['autoPublish'] ?? {}) as Record<string, unknown>;
  const agentRaw = (o['agent'] ?? {}) as Record<string, unknown>;
  const screenRaw = (agentRaw['screen'] ?? {}) as Record<string, unknown>;
  const reviewRaw = (agentRaw['review'] ?? {}) as Record<string, unknown>;
  const wsRaw = (o['workspace'] ?? {}) as Record<string, unknown>;
  const pluginsRaw = o['plugins'];
  // Merged by id rather than replaced: a machine-wide `plugins.git.worktreeRoot`
  // should survive a project that only configures p4.
  let plugins = base.plugins;
  if (pluginsRaw !== undefined) {
    if (typeof pluginsRaw === 'object' && pluginsRaw !== null && !Array.isArray(pluginsRaw)) {
      plugins = { ...base.plugins, ...(pluginsRaw as Record<string, Record<string, unknown>>) };
    } else {
      warnings.push(`${where}: "plugins" must be an object keyed by plugin id; ignoring`);
    }
  }

  const defaultProvider = str(o['defaultProvider'], base.defaultProvider, 'defaultProvider');
  const defaultModel = str(o['defaultModel'], base.defaultModel, 'defaultModel');
  const defaultEffort = effort(o['defaultEffort'], base.defaultEffort, 'defaultEffort');
  const workspaceSetup = str(wsRaw['setup'], base.workspace.setup, 'workspace.setup');
  const screenModel = str(screenRaw['model'], base.agent.screen.model, 'agent.screen.model');
  const reviewModel = str(reviewRaw['model'], base.agent.review.model, 'agent.review.model');

  return {
    port: num(o['port'], base.port, 'port'),
    logLevel: level(o['logLevel'], base.logLevel, 'logLevel'),
    ...(defaultProvider === undefined ? {} : { defaultProvider }),
    ...(defaultModel === undefined ? {} : { defaultModel }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
    mcp: {
      allowDirectDispatch: bool(
        mcpRaw['allowDirectDispatch'],
        base.mcp.allowDirectDispatch,
        'mcp.allowDirectDispatch',
      ),
    },
    autoPublish: { enabled: bool(autoRaw['enabled'], base.autoPublish.enabled, 'autoPublish.enabled') },
    // Replaced rather than merged, unlike `plugins`. A permission list has to be
    // readable as the complete answer for this project — inheriting entries from
    // a machine-wide file the project never mentions is how a narrowing edit
    // silently fails to narrow.
    agent: {
      autoAllow: strList(agentRaw['autoAllow'], base.agent.autoAllow, 'agent.autoAllow'),
      alwaysAsk: strList(agentRaw['alwaysAsk'], base.agent.alwaysAsk, 'agent.alwaysAsk'),
      review: {
        enabled: bool(reviewRaw['enabled'], base.agent.review.enabled, 'agent.review.enabled'),
        ...(reviewModel === undefined ? {} : { model: reviewModel }),
      },
      screen: {
        enabled: bool(screenRaw['enabled'], base.agent.screen.enabled, 'agent.screen.enabled'),
        ...(screenModel === undefined ? {} : { model: screenModel }),
      },
    },
    workspace: {
      ...(workspaceSetup === undefined ? {} : { setup: workspaceSetup }),
      setupTimeoutMs: num(
        wsRaw['setupTimeoutMs'],
        base.workspace.setupTimeoutMs,
        'workspace.setupTimeoutMs',
      ),
    },
    plugins,
  };
}
