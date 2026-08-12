import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { DoctorCheck, DoctorReport } from '@pied/plugin-api';
import type { PiedConfig } from '../config.js';
import { configFile, eventLogFile } from '../paths.js';
import type { PluginRegistry } from '../plugins/registry.js';
import { buildIsStale } from '../stalebuild.js';
import type { LiveConfigState } from './daemon.js';

/**
 * `pied doctor` is written for a machine first.
 *
 * An agent runs diagnose -> fix -> diagnose until `ok`, so a `fix.command` must
 * be a command that *changes* something. A read-only command handed out as a fix
 * makes that loop non-terminating, which is worse than no fix at all — a dead
 * end at least stops. Checks with no corrective command therefore carry none,
 * and say what is wrong in `detail` instead.
 *
 * Checks a person must perform themselves (browser OAuth, credentials, a
 * multi-gigabyte first sync, any policy choice) are marked `automatable: false`
 * with a reason — that flag is the boundary of unattended setup, and an agent
 * that ignores it will hang on a browser prompt.
 */

export interface DoctorDeps {
  readonly registry: PluginRegistry;
  readonly config: PiedConfig;
  readonly projectDir: string;
  readonly vcsDetected?: string;
  readonly configWarnings?: readonly string[];
  /** Where plugins were looked for. Reported when none were found. */
  readonly searchPaths?: readonly string[];
  /**
   * What a process already running this project says about its own configuration.
   *
   * Absent means nothing answered, or nothing could be established — never "it is
   * current". `deps.config` cannot stand in for it: read from inside a daemon it is
   * the live snapshot, read standalone it is the file, and the whole question is
   * whether those two are still the same thing.
   */
  readonly live?: LiveConfigState;
  /**
   * The newest mtime across the daemon's own build outputs, from `newestBuildMtime()`.
   *
   * Injected rather than read here, the same shape as `live`: the caller is the
   * process launched from the checkout and so the one that can find its dist, and
   * absent means the build-staleness check is skipped — never that the build is
   * current. The engine-internal `doctor()` passes neither this nor a `startedAt`,
   * so the check simply does not appear there; the standalone path a person runs
   * passes both.
   */
  readonly buildMtimeMs?: number;
}

const MIN_NODE_MAJOR = 22;

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  checks.push(nodeCheck());

  // Whether anything written to the file has reached the process that acts on it.
  //
  // First of the config checks on purpose: every one below reads the file, so if a
  // running daemon is on an older snapshot then "workspace.setup is set" is a fact
  // about the file and not about what the next dispatch will do.
  const stale = staleConfigCheck(deps);
  if (stale) checks.push(stale);

  // The other way a running process serves what the disk has moved past: not the
  // config it was started with but the *code*. A detached daemon holds its engine
  // and plugins in memory, so `npm run build` reaches it only through a restart —
  // and until this, only the TUI ever said so.
  const staleBuild = staleBuildCheck(deps);
  if (staleBuild) checks.push(staleBuild);

  for (const warning of deps.configWarnings ?? []) {
    checks.push({
      id: 'config.warning',
      status: 'warn',
      // No fix command: only the user knows what the value was meant to be, and
      // `pied schema config` would only print the schema again.
      detail: `${warning} — correct it in pied.config.json (\`pied schema config\` lists the valid keys)`,
    });
  }

  // Plugin load outcomes -------------------------------------------------
  const statuses = deps.registry.statuses();
  if (statuses.length === 0) {
    checks.push({
      id: 'plugins.none',
      status: 'fail',
      detail:
        'no plugins were found in any search path' +
        (deps.searchPaths?.length ? ` (${deps.searchPaths.join(', ')})` : '') +
        '; in a source checkout the bundled plugins are built by `npm run build`',
    });
  }
  for (const s of statuses) {
    if (s.status === 'failed') {
      // The reason is the whole answer here; no command turns a broken plugin
      // into a working one.
      checks.push({
        id: `plugin.${s.id}.load`,
        status: 'fail',
        detail: s.reason ?? 'failed to load',
      });
    }
  }

  // Providers ------------------------------------------------------------
  const providerIds = deps.registry.providerIds();
  if (providerIds.length === 0) {
    checks.push({
      id: 'provider.none',
      status: 'fail',
      detail: 'no provider plugin loaded, so no agent can be dispatched',
    });
  }
  const advertised: string[] = [];
  for (const id of providerIds) {
    const adapter = deps.registry.provider(id);
    if (!adapter) continue;
    try {
      const probe = await adapter.probe();
      advertised.push(...probe.models);
      checks.push({
        id: `provider.${id}.available`,
        status: probe.available ? 'pass' : 'fail',
        detail: probe.available
          ? `${id} ${probe.version ?? ''}`.trim()
          : `${id} is not usable on this machine`,
        // No fix here on purpose: the adapter's own `issues` below carry the
        // real ones (install, log in), and a second competing fix would send an
        // agent down the wrong branch.
      });
      checks.push(...probe.issues);
    } catch (err) {
      checks.push({
        id: `provider.${id}.probe`,
        status: 'fail',
        detail: `probe() threw: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // Which provider gets used when a task does not name one -----------------
  if (deps.config.defaultProvider === undefined && providerIds.length > 1) {
    checks.push({
      id: 'config.defaultProvider',
      status: 'warn',
      detail:
        `${providerIds.length} providers are loaded (${providerIds.join(', ')}) and none is pinned, ` +
        `so the orchestrator and bare dispatches use whichever loaded first ("${providerIds[0]}")`,
      fix: {
        command: `pied config set defaultProvider ${providerIds[0]}`,
        automatable: false,
        reason: 'Only the user knows which provider they want as the default.',
      },
    });
  } else if (
    deps.config.defaultProvider !== undefined &&
    !providerIds.includes(deps.config.defaultProvider)
  ) {
    checks.push({
      id: 'config.defaultProvider',
      status: 'fail',
      detail:
        `defaultProvider is "${deps.config.defaultProvider}" but no provider with that id is loaded ` +
        `(loaded: ${providerIds.join(', ')})`,
      // Not `pied plugin list` — that only reports, so an AI running the
      // diagnose→fix loop would re-run it forever against an unchanged check.
      fix: {
        command: `pied config set defaultProvider ${providerIds[0] ?? '<provider-id>'}`,
        automatable: false,
        reason: 'Only the user knows which of the loaded providers they meant.',
      },
    });
  }

  // Which model gets used --------------------------------------------------
  //
  // A failure, not a warning: `Engine` refuses to start a session without one
  // rather than let the provider's SDK pick. Passing no model looked like "the
  // sensible default" and was measured as `claude-opus-4-5-20251101` on
  // provider-claude, unaffected by anything the user had configured — and the log
  // could not name it afterwards.
  if (deps.config.defaultModel === undefined) {
    checks.push({
      id: 'config.defaultModel',
      status: 'fail',
      detail:
        'no defaultModel is set, so no agent can be dispatched' +
        (advertised.length > 0 ? ` — loaded providers advertise: ${advertised.join(', ')}` : ''),
      fix: {
        command: `pied config set --machine defaultModel ${advertised[0] ?? '<model>'}`,
        automatable: false,
        reason: 'Choosing a model is choosing what it costs, which is the user\'s call.',
      },
    });
  }

  // VCS ------------------------------------------------------------------
  //
  // The detected provider is probed as well as named. `vcsDetected` used to be
  // the whole VCS section, which meant every check a WorkspaceProvider.probe()
  // reported — git missing from PATH, an unset Perforce poolRoot, an unprovisioned
  // pool — was written, documented as "rolled into pied doctor", and never run.
  // Only the detected one: probing Perforce on a git machine would report p4 as
  // missing when nothing here needs it.
  checks.push(
    deps.vcsDetected
      ? {
          id: 'vcs.detected',
          status: 'pass',
          detail: `${deps.vcsDetected} claimed ${deps.projectDir}`,
        }
      : {
          id: 'vcs.detected',
          status: 'fail',
          detail: `no vcs plugin claimed ${deps.projectDir}`,
          fix: {
            command: 'git init',
            automatable: false,
            reason:
              'Creating a repository changes the project layout — confirm with the user before running it.',
          },
        },
  );

  if (deps.vcsDetected !== undefined) {
    const provider = deps.registry.vcsProvider(deps.vcsDetected);
    if (provider) {
      // `probe()` is contracted not to throw, but doctor has to stay usable
      // precisely when a plugin is misbehaving — same reason the provider probes
      // above are wrapped.
      try {
        const probe = await provider.probe();
        checks.push(...probe.issues);
      } catch (err) {
        checks.push({
          id: `vcs.${deps.vcsDetected}.probe`,
          status: 'fail',
          detail: `probe() threw: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  if (deps.vcsDetected === 'git') {
    const ignored = stateIgnoredCheck(deps.projectDir);
    if (ignored) checks.push(ignored);
  }

  // Can a dispatched agent actually build what it edits? ------------------
  if (deps.config.workspace.setup === undefined) {
    const detected = detectDependencyManager(deps.projectDir);
    if (detected) {
      checks.push({
        id: 'workspace.setup',
        status: 'warn',
        detail:
          `${detected.marker} is present, so this project installs dependencies, but workspace.setup is unset — ` +
          `an agent gets a fresh checkout with none of them and can edit code without being able to build or test it`,
        fix: {
          command: `pied config set workspace.setup "${detected.command}"`,
          automatable: false,
          reason: 'Only the user knows how this project builds; the suggested command is a guess from the lockfile.',
        },
      });
    }
  }

  // Policy toggles that weaken the approval gates ------------------------
  if (deps.config.autoPublish.enabled) {
    checks.push({
      id: 'policy.autoPublish',
      status: 'warn',
      detail:
        'autoPublish.enabled is true — pushes and submits will go out without a human approving them',
      fix: {
        command: 'pied config set autoPublish.enabled false',
        automatable: false,
        reason: 'This is a deliberate policy choice; only the user should reverse it.',
      },
    });
  }
  const { autoAllow, alwaysAsk } = deps.config.agent;
  if (autoAllow.length > 0) {
    const quoted = (xs: readonly string[]): string => xs.map((p) => `"${p}"`).join(', ');
    checks.push({
      id: 'policy.agentAutoAllow',
      status: 'warn',
      // Both lists printed verbatim, and both matter: the machine layer sets
      // them for every project on the box, and the exceptions are the half that
      // makes a wide allow list defensible. A count would say a decision was
      // made and not which one.
      detail:
        `agent.autoAllow has ${autoAllow.length} pattern(s) — Bash commands matching them run without a person seeing them: ` +
        quoted(autoAllow) +
        (alwaysAsk.length > 0
          ? `. Except agent.alwaysAsk, which always reaches a person: ${quoted(alwaysAsk)}`
          : '. Nothing is excepted — agent.alwaysAsk is empty.'),
      fix: {
        command: 'pied config set agent.autoAllow "[]"',
        automatable: false,
        reason: 'This is a deliberate policy choice; only the user should reverse it.',
      },
    });
  }
  // A catch-all leaves nothing `undecided`, so the screener never runs. Both
  // settings look active in the file and one of them silently is not — which
  // is worse than either choice made on purpose, because the user believes a
  // judgement is happening that never happens.
  if (deps.config.agent.screen.enabled && autoAllow.includes('*')) {
    checks.push({
      id: 'policy.agentScreenUnreachable',
      status: 'warn',
      detail:
        'agent.screen.enabled is true but agent.autoAllow contains "*", which decides every eligible ' +
        'command before the screener sees one — the screener will never run. Narrow autoAllow to the ' +
        'commands you are certain about and let the screener answer the rest, or turn the screener off.',
      fix: {
        command: 'pied config set agent.screen.enabled false',
        automatable: false,
        reason: 'Only the user knows which of the two they meant to be deciding.',
      },
    });
  }
  if (deps.config.agent.screen.enabled) {
    checks.push({
      id: 'policy.agentScreen',
      status: 'warn',
      detail:
        'agent.screen.enabled is true — a model decides the Bash commands the rules left undecided. ' +
        'It cannot reach a chained command, a guard-denied one, or anything in agent.alwaysAsk, ' +
        'and every decision it makes is in the event log with its reason.',
      fix: {
        command: 'pied config set agent.screen.enabled false',
        automatable: false,
        reason: 'This is a deliberate policy choice; only the user should reverse it.',
      },
    });
  }
  if (deps.config.mcp.allowDirectDispatch) {
    checks.push({
      id: 'policy.mcpDirectDispatch',
      status: 'warn',
      detail:
        'mcp.allowDirectDispatch is true — an external AI can start agents without a human approving the plan',
      fix: {
        command: 'pied config set mcp.allowDirectDispatch false',
        automatable: false,
        reason: 'This is a deliberate policy choice; only the user should reverse it.',
      },
    });
  }

  // Extensions report last: they are optional capability, and a broken one
  // should read as an addendum rather than burying the core diagnosis.
  checks.push(...(await deps.registry.doctorChecks()));

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks };
}

/**
 * A running daemon serving configuration nobody can see any more.
 *
 * The failure this reports had no symptom: `pied config set workspace.setup ...`
 * wrote the file, the daemon kept the snapshot it booted with, and both `doctor`
 * and `config get` read the file and agreed the setting was in effect. So the
 * diagnose→fix loop reported itself complete while five workspaces were being
 * provisioned with no dependencies in them.
 *
 * A **fail** rather than a warn, and that is the whole point: `ok` is
 * `every(status !== 'fail')` and an agent loops until `ok`, so a warn here would
 * end that loop with the daemon still on the old values — the same false
 * completion, one step along. It is also the shape `config.defaultModel` already
 * uses: not a caveat about how something behaves, a statement that the
 * configuration is not in effect.
 */
function staleConfigCheck(deps: DoctorDeps): DoctorCheck | undefined {
  const live = deps.live;
  // Nothing answered, or nothing could be established. Silence, never a pass:
  // freshness that was not verified must not be reported as verified.
  if (!live) return undefined;

  const where = live.port === undefined ? '' : ` on port ${live.port}`;
  if (live.staleConfigKeys.length === 0) {
    return {
      id: 'config.stale',
      status: 'pass',
      detail: `the pied process serving this project${where} is running the configuration in ${configFile(deps.projectDir)}`,
    };
  }

  const since = live.startedAt === undefined ? '' : `, started ${live.startedAt},`;
  return {
    id: 'config.stale',
    status: 'fail',
    detail:
      `the pied process serving this project${where}${since} is running the configuration it was started ` +
      `with — ${live.staleConfigKeys.length} setting(s) now differ from ${configFile(deps.projectDir)}: ` +
      `${live.staleConfigKeys.join(', ')}. Those values are not in effect for anything it does. ` +
      '`pied config set` writes the file and cannot reach into a running process, and every other check ' +
      'here reads that same file — so they will all agree the value is set.',
    fix: {
      // A command now, because `pied stop` exists. Automatable because the setup
      // this check was written for has nothing running: it succeeds, the next
      // command starts a daemon on the current configuration, and the loop moves
      // on. It is `pied stop` and not `--force` on purpose — the refusal is what
      // keeps an unattended run from spending five agents' turns, and the decision
      // to pay that stays where a person can make it.
      command: 'pied stop',
      automatable: true,
      reason:
        'A restart ends every live session, and each loses the turn it was in — so this refuses while any is running, and `pied stop --force` is how that is chosen. No work is at risk either way: every workspace lease survives, and a restart re-attaches what the provider can resume and surfaces the rest as ORPHANED.',
    },
  };
}

/**
 * A running daemon serving code the checkout has moved past.
 *
 * The same failure shape as `config.stale` and the same fix, for the build instead
 * of the config: a **fail**, because `ok` is `every(status !== 'fail')` and an
 * agent loops until `ok` — a warn would let the loop finish with the daemon still
 * on the old engine. Absent, never a pass, whenever the answer is not knowable:
 * no daemon answered (`live`/`startedAt` missing), or the build could not be read
 * (`buildMtimeMs` unset or zero). Reporting a freshness that was not verified is
 * the lie this check exists to catch, one step along.
 */
function staleBuildCheck(deps: DoctorDeps): DoctorCheck | undefined {
  const live = deps.live;
  if (!live || live.startedAt === undefined || !deps.buildMtimeMs || deps.buildMtimeMs <= 0) {
    return undefined;
  }

  const where = live.port === undefined ? '' : ` on port ${live.port}`;
  if (!buildIsStale(live.startedAt, deps.buildMtimeMs)) {
    return {
      id: 'build.stale',
      status: 'pass',
      detail: `the pied process serving this project${where} is running the current build`,
    };
  }

  return {
    id: 'build.stale',
    status: 'fail',
    detail:
      `the pied process serving this project${where}, started ${live.startedAt}, booted before the ` +
      'current build on disk — it holds its engine and plugins in memory, so it is running older code ' +
      'than the last `npm run build` produced, and every check here that reads a plugin or a probe is ' +
      'answering from that older code. `pied stop` and the next pied command starts a fresh one.',
    fix: {
      // Identical to `config.stale`: a command that changes something, automatable
      // because `pied stop` refuses while any session is live and so cannot spend an
      // unattended run's agents; `--force` is where paying that stays a person's call.
      command: 'pied stop',
      automatable: true,
      reason:
        'A restart ends every live session, and each loses the turn it was in — so this refuses while any is running, and `pied stop --force` is how that is chosen. No work is at risk either way: every workspace lease survives, and a restart re-attaches what the provider can resume and surfaces the rest as ORPHANED.',
    },
  };
}

/**
 * Pied's own state directory, in a repository nobody told to ignore it.
 *
 * `.pied/` holds the event log and its write-ahead files, so until it is ignored
 * every `git status` in the project reports Pied's state as untracked work —
 * measured on a real repository, where it then had to be kept out of a commit by
 * hand.
 *
 * `git check-ignore` is asked rather than `.gitignore` read: the answer depends on
 * nested ignore files, `.git/info/exclude` and a global excludes file, and
 * re-implementing that is how a check becomes confidently wrong. It exits 0 for
 * ignored, 1 for not, and 128 when it cannot tell — the last of which has to stay
 * silent, because a warning about nothing is worse than no warning.
 */
function stateIgnoredCheck(projectDir: string): DoctorCheck | undefined {
  // The log file rather than the directory: a directory-only pattern (`.pied/`)
  // does not match a path git cannot see is a directory, so asking about `.pied`
  // answers "not ignored" on a project that has already fixed this.
  const logPath = relative(projectDir, eventLogFile(projectDir)).split(sep).join('/');
  const stateDir = logPath.split('/')[0];
  if (stateDir === undefined || gitIgnores(projectDir, logPath) !== false) return undefined;

  // `--git-path` rather than `.git/info/exclude`: in a linked worktree `.git` is a
  // file, so that path does not exist — git answers with the main repository's copy,
  // absolute and forward-slashed even on Windows.
  const exclude = gitPathOf(projectDir, 'info/exclude');
  const fix = exclude === undefined ? undefined : appendLineCommand(exclude, `${stateDir}/`);

  return {
    id: 'project.stateIgnored',
    status: 'warn',
    // The detail carries the whole answer, because `fix` is absent whenever the
    // path cannot be embedded safely and a check with no fix has to be actionable
    // by reading.
    detail:
      `git does not ignore ${stateDir}/, where Pied keeps this project's event log — so every ` +
      `\`git status\` from the first daemon start reports it as untracked. Adding ${stateDir}/ to ` +
      `${exclude ?? "git's own local excludes"} leaves no change to commit; put it in .gitignore ` +
      'instead if everyone working on this repository should inherit it.',
    // Writing inside `.git/` is what `vcs-git` already does for its pre-push hook.
    // The rule it observes — never overwrite what somebody else wrote — is about
    // the user's tracked files, and `.gitignore` is one of those while
    // `info/exclude` is not.
    ...(fix === undefined ? {} : { fix: { command: fix, automatable: true } }),
  };
}

/**
 * Appending a line to a file, without depending on what the shell does with `>>`.
 *
 * `echo x >> file` is not portable enough to hand out unsupervised, and the way it
 * fails is the worst available: measured, Windows PowerShell 5.1 appends UTF-16LE,
 * so a UTF-8 `info/exclude` ends up half one encoding and half the other,
 * `git check-ignore` still answers "not ignored", and the diagnose→fix loop runs
 * forever — having corrupted a file on its way past. That is the shape the
 * read-only-fix rule exists to forbid, made worse by being `automatable`.
 * `appendFileSync` writes UTF-8 whichever shell invoked node, and node is
 * guaranteed here: `node.version` is the first check, and `./pied` is `exec node`.
 *
 * The leading newline is for a file that does not end in one — a plain append joins
 * onto its last pattern and breaks that too, while a blank line in an exclude file
 * matches nothing.
 *
 * `undefined` when the path cannot go inside a quoted string; the check then ships
 * without a fix rather than with one that will not parse.
 *
 * Exported to be asserted on directly: the quoting is the part that has to be right
 * and the part a report cannot show you.
 */
export function appendLineCommand(path: string, line: string): string | undefined {
  const target = path.replace(/\\/g, '/');
  if (/['"\r\n]/.test(target)) return undefined;
  return `node -e "require('fs').appendFileSync('${target}','\\n${line}\\n')"`;
}

/** `true` ignored, `false` not, `undefined` git could not answer. */
function gitIgnores(projectDir: string, path: string): boolean | undefined {
  try {
    execFileSync('git', ['check-ignore', '-q', '--', path], {
      cwd: projectDir,
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch (err) {
    // Exit 1 is a real answer. Anything else — 128, git not installed — is not.
    return (err as { status?: unknown }).status === 1 ? false : undefined;
  }
}

function gitPathOf(projectDir: string, name: string): string | undefined {
  try {
    const out = execFileSync('git', ['rev-parse', '--git-path', name], {
      cwd: projectDir,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A lockfile means a fresh checkout is missing its dependencies.
 *
 * Deliberately lockfile-driven rather than clever: a lockfile is unambiguous
 * evidence that something must be installed before the tree builds, and the
 * command it implies is a good enough starting point for a suggestion the user
 * has to approve anyway. A project with no entry here (a C++ tree, a docs repo)
 * gets no warning — silence here is "nothing detected", not "nothing needed".
 */
const DEPENDENCY_MARKERS: readonly { readonly marker: string; readonly command: string }[] = [
  { marker: 'pnpm-lock.yaml', command: 'pnpm install --frozen-lockfile' },
  { marker: 'yarn.lock', command: 'yarn install --immutable' },
  { marker: 'bun.lockb', command: 'bun install' },
  { marker: 'package-lock.json', command: 'npm ci' },
  { marker: 'uv.lock', command: 'uv sync' },
  { marker: 'poetry.lock', command: 'poetry install' },
  { marker: 'Gemfile.lock', command: 'bundle install' },
  { marker: 'Cargo.lock', command: 'cargo fetch' },
  { marker: 'go.sum', command: 'go mod download' },
];

function detectDependencyManager(
  projectDir: string,
): { readonly marker: string; readonly command: string } | undefined {
  return DEPENDENCY_MARKERS.find((m) => existsSync(join(projectDir, m.marker)));
}

function nodeCheck(): DoctorCheck {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (major >= MIN_NODE_MAJOR) {
    return { id: 'node.version', status: 'pass', detail: `node ${process.versions.node}` };
  }
  return {
    id: 'node.version',
    status: 'fail',
    detail: `node ${process.versions.node} is too old; node:sqlite needs >= ${MIN_NODE_MAJOR}`,
    fix: {
      command: `Install Node >= ${MIN_NODE_MAJOR}`,
      automatable: false,
      reason: 'Changing the system Node install is the user’s call.',
    },
  };
}
