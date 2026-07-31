import type { DoctorCheck, DoctorReport } from '@pied/plugin-api';
import type { PiedConfig } from '../config.js';
import type { PluginRegistry } from '../plugins/registry.js';

/**
 * `pied doctor` is written for a machine first.
 *
 * Every non-passing check carries a `fix.command`, so an agent can run
 * diagnose -> fix -> diagnose until `ok`. Checks that a person must perform
 * themselves (browser OAuth, credentials, a multi-gigabyte first sync) are
 * marked `automatable: false` with a reason — that flag is the boundary of
 * unattended setup, and an agent that ignores it will hang on a browser prompt.
 */

export interface DoctorDeps {
  readonly registry: PluginRegistry;
  readonly config: PiedConfig;
  readonly projectDir: string;
  readonly vcsDetected?: string;
  readonly configWarnings?: readonly string[];
}

const MIN_NODE_MAJOR = 22;

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  checks.push(nodeCheck());

  for (const warning of deps.configWarnings ?? []) {
    checks.push({
      id: 'config.warning',
      status: 'warn',
      detail: warning,
      fix: { command: 'pied schema config', automatable: true },
    });
  }

  // Plugin load outcomes -------------------------------------------------
  const statuses = deps.registry.statuses();
  if (statuses.length === 0) {
    checks.push({
      id: 'plugins.none',
      status: 'fail',
      detail: 'no plugins were found in any search path',
      fix: {
        command: 'pied plugin list --json',
        automatable: true,
      },
    });
  }
  for (const s of statuses) {
    if (s.status === 'failed') {
      checks.push({
        id: `plugin.${s.id}.load`,
        status: 'fail',
        detail: s.reason ?? 'failed to load',
        fix: { command: `pied plugin list --json`, automatable: true },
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
      fix: { command: 'pied plugin list --json', automatable: true },
    });
  }
  for (const id of providerIds) {
    const adapter = deps.registry.provider(id);
    if (!adapter) continue;
    try {
      const probe = await adapter.probe();
      checks.push({
        id: `provider.${id}.available`,
        status: probe.available ? 'pass' : 'fail',
        detail: probe.available
          ? `${id} ${probe.version ?? ''}`.trim()
          : `${id} is not usable on this machine`,
        ...(probe.available
          ? {}
          : { fix: { command: `pied plugin list --json`, automatable: true } }),
      });
      checks.push(...probe.issues);
    } catch (err) {
      checks.push({
        id: `provider.${id}.probe`,
        status: 'fail',
        detail: `probe() threw: ${err instanceof Error ? err.message : String(err)}`,
        fix: { command: 'pied plugin list --json', automatable: true },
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
      detail: `defaultProvider is "${deps.config.defaultProvider}" but no provider with that id is loaded`,
      fix: { command: 'pied plugin list --json', automatable: true },
    });
  }

  // VCS ------------------------------------------------------------------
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
