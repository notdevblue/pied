import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DoctorCheck, DoctorReport } from '@pied/plugin-api';
import type { PiedConfig } from '../config.js';
import type { PluginRegistry } from '../plugins/registry.js';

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
}

const MIN_NODE_MAJOR = 22;

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  checks.push(nodeCheck());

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
