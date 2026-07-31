import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  defineVcs,
  type DoctorCheck,
  type PluginHostApi,
  type PublishResult,
  type ReleaseReason,
  type SetupResult,
  type SetupStep,
  type Workspace,
  type WorkspaceCapacity,
  type WorkspaceProvider,
} from '@pied/plugin-api';
import { LeaseStore } from './leases.js';
import { openedLocalPaths, p4, p4Input, parseTagged, slotName, unresolvedPaths } from './p4.js';

/**
 * Perforce workspace isolation through a reusable client pool.
 *
 * Git can make a worktree in seconds, so `vcs-git` creates one per agent.
 * Perforce cannot: an isolated workspace means a separate client with its own
 * root and its own sync, which on a game depot is tens of gigabytes. Creating
 * one per dispatch would make every dispatch unusable.
 *
 * So the pool is provisioned once by `pied vcs setup` — the full sync cost is
 * paid deliberately, up front, where the user can see it — and agents borrow a
 * slot and give it back. Each slot root holds a `.p4config` naming its client,
 * which is what makes an agent's own `p4` commands land in its own workspace
 * without the agent knowing the pool exists.
 */

interface Config {
  readonly poolRoot: string;
  readonly poolSize: number;
  readonly clientTemplate?: string;
  readonly clientPrefix?: string;
  /** A depot big enough to need a pool is a depot whose sync outlasts any fixed guess. */
  readonly syncTimeoutMs: number;
  readonly submitTimeoutMs: number;
}

const DEFAULT_SYNC_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_SUBMIT_TIMEOUT_MS = 30 * 60 * 1000;

function readConfig(host: PluginHostApi): Config {
  const c = host.config;
  const str = (k: string): string | undefined =>
    typeof c[k] === 'string' && (c[k] as string).length > 0 ? (c[k] as string) : undefined;
  const size = typeof c['poolSize'] === 'number' ? (c['poolSize'] as number) : 4;
  const ms = (k: string, dflt: number): number =>
    typeof c[k] === 'number' && (c[k] as number) > 0 ? (c[k] as number) : dflt;
  return {
    poolRoot: str('poolRoot') ?? '',
    poolSize: Math.max(1, Math.min(32, size)),
    ...(str('clientTemplate') === undefined ? {} : { clientTemplate: str('clientTemplate')! }),
    ...(str('clientPrefix') === undefined ? {} : { clientPrefix: str('clientPrefix')! }),
    syncTimeoutMs: ms('syncTimeoutMs', DEFAULT_SYNC_TIMEOUT_MS),
    submitTimeoutMs: ms('submitTimeoutMs', DEFAULT_SUBMIT_TIMEOUT_MS),
  };
}

class P4PoolProvider implements WorkspaceProvider {
  readonly #host: PluginHostApi;
  readonly #config: Config;
  readonly #leases: LeaseStore;

  constructor(host: PluginHostApi) {
    this.#host = host;
    this.#config = readConfig(host);
    this.#leases = new LeaseStore(host.paths.dataDir);
  }

  get #project(): string {
    return this.#host.paths.projectDir;
  }

  #slotRoot(index: number): string {
    return join(resolve(this.#config.poolRoot), `ws${String(index + 1).padStart(2, '0')}`);
  }

  async #user(): Promise<string> {
    const r = await p4(this.#project, ['-ztag', 'info']);
    return parseTagged(r.stdout)[0]?.['userName'] ?? 'user';
  }

  async #clientName(index: number): Promise<string> {
    const prefix = this.#config.clientPrefix ?? (await this.#user());
    return slotName(prefix, index);
  }

  // ------------------------------------------------------------------ setup

  /**
   * Create the pool and sync it once.
   *
   * Idempotent by design: a run that dies partway through (a sync on a large
   * depot is a long time to stay alive) can be re-run and picks up where it
   * stopped, rather than tearing down clients that already hold data.
   */
  async setup(): Promise<SetupResult> {
    const steps: SetupStep[] = [];
    const fail = (label: string, detail: string): SetupResult => {
      steps.push({ label, ok: false, detail });
      return { ok: false, steps };
    };

    if (this.#config.poolRoot.length === 0) {
      return fail(
        'config',
        'plugins.p4.poolRoot is not set — choose a directory with room for one full sync per slot, e.g. `pied config set plugins.p4.poolRoot D:/p4pool`',
      );
    }

    const info = await p4(this.#project, ['-ztag', 'info']);
    if (info.code !== 0) {
      return fail('connect', info.stderr.trim() || 'p4 info failed');
    }
    const user = parseTagged(info.stdout)[0]?.['userName'] ?? '';
    steps.push({ label: 'connect', ok: true, detail: `p4 as ${user}` });

    for (let i = 0; i < this.#config.poolSize; i++) {
      const client = await this.#clientName(i);
      const root = this.#slotRoot(i);
      mkdirSync(root, { recursive: true });

      const exists = (await p4(this.#project, ['clients', '-e', client])).stdout.includes(client);
      if (!exists) {
        const created = await this.#createClient(client, root);
        if (!created.ok) return fail(`client ${client}`, created.detail);
      }

      // The .p4config is the whole trick: every p4 command run inside this root
      // picks up this client, including the ones the agent runs itself.
      writeFileSync(join(root, '.p4config'), `P4CLIENT=${client}\n`, 'utf8');

      const sync = await p4(root, ['sync'], this.#config.syncTimeoutMs);
      if (sync.code !== 0 && !/up-to-date/i.test(sync.stderr)) {
        return fail(`sync ${client}`, sync.stderr.trim() || sync.stdout.trim());
      }
      steps.push({ label: `slot ${i + 1}`, ok: true, detail: `${client} at ${root}` });
    }

    return { ok: true, steps };
  }

  async #createClient(client: string, root: string): Promise<{ ok: boolean; detail: string }> {
    const template = this.#config.clientTemplate;
    const spec = await p4(
      this.#project,
      template ? ['client', '-o', '-t', template, client] : ['client', '-o', client],
    );
    if (spec.code !== 0) return { ok: false, detail: spec.stderr.trim() || 'p4 client -o failed' };

    // Rewrite Root, and rewrite the view's client side to this client's name —
    // a template's view still names the template client.
    const templateName = template ?? client;
    const text = spec.stdout
      .split('\n')
      .map((line) => (/^Root:/.test(line) ? `Root:\t${root}` : line))
      .join('\n')
      .replaceAll(`//${templateName}/`, `//${client}/`);

    const applied = await p4Input(this.#project, ['client', '-i'], text);
    return applied.code === 0
      ? { ok: true, detail: 'created' }
      : { ok: false, detail: applied.stderr.trim() || 'p4 client -i failed' };
  }

  // --------------------------------------------------------------- lifecycle

  async capacity(): Promise<WorkspaceCapacity> {
    const used = Object.keys(this.#leases.read()).length;
    return { available: Math.max(0, this.#config.poolSize - used), total: this.#config.poolSize };
  }

  async acquire(taskId: string): Promise<Workspace> {
    // Re-acquiring the same task returns its existing slot. That is the path a
    // restarted daemon takes while it still holds the lease.
    const held = this.#leases.slotFor(taskId);
    if (held !== undefined) {
      const index = Number.parseInt(held, 10);
      return this.#workspaceFor(index, taskId, this.#leases.read()[held]!.changelist);
    }

    const leases = this.#leases.read();
    let index = -1;
    for (let i = 0; i < this.#config.poolSize; i++) {
      if (leases[String(i)] === undefined) {
        index = i;
        break;
      }
    }
    if (index < 0) {
      throw new Error(
        `all ${this.#config.poolSize} Perforce workspaces are in use; finish or discard an agent, or raise plugins.p4.poolSize and re-run \`pied vcs setup\``,
      );
    }

    const root = this.#slotRoot(index);
    if (!existsSync(join(root, '.p4config'))) {
      throw new Error(
        `pool slot ${index + 1} is not provisioned (${root}); run \`pied vcs setup\` first`,
      );
    }

    const sync = await p4(root, ['sync'], this.#config.syncTimeoutMs);
    if (sync.code !== 0 && !/up-to-date/i.test(sync.stderr)) {
      throw new Error(`p4 sync failed for slot ${index + 1}: ${sync.stderr.trim()}`);
    }

    const changelist = await this.#createChangelist(root, taskId);
    this.#leases.claim(String(index), {
      taskId,
      changelist,
      acquiredAt: new Date().toISOString(),
    });
    return this.#workspaceFor(index, taskId, changelist);
  }

  async #workspaceFor(index: number, taskId: string, changelist: string): Promise<Workspace> {
    const client = await this.#clientName(index);
    return {
      id: client,
      root: this.#slotRoot(index),
      taskId,
      // A slot no task has finished in holds depot content and nothing else.
      // Marked on release rather than on acquire so a daemon that dies mid-setup
      // re-runs it on the way back up instead of handing out an unbuildable root.
      fresh: !this.#leases.wasUsed(String(index)),
      handle: { slot: String(index), client, changelist },
    };
  }

  async #createChangelist(root: string, taskId: string): Promise<string> {
    const spec = await p4(root, ['change', '-o']);
    if (spec.code !== 0) throw new Error(`p4 change -o failed: ${spec.stderr.trim()}`);
    const text = spec.stdout.replace(
      /^Description:\n(\t.*\n)*/m,
      `Description:\n\tpied: ${taskId}\n`,
    );
    const created = await p4Input(root, ['change', '-i'], text);
    const m = /Change (\d+) created/.exec(created.stdout);
    if (!m?.[1]) {
      throw new Error(`could not create a changelist: ${created.stderr.trim() || created.stdout.trim()}`);
    }
    return m[1];
  }

  async changedFiles(ws: Workspace): Promise<readonly string[]> {
    const cl = ws.handle['changelist'];
    if (!cl) return [];
    const opened = await p4(ws.root, ['-ztag', 'opened', '-c', cl]);
    if (opened.code !== 0) return [];
    const root = resolve(ws.root);
    return openedLocalPaths(opened.stdout).map((abs) => {
      const rel = resolve(abs).slice(root.length).replace(/^[\\/]+/, '');
      return rel.replace(/\\/g, '/');
    });
  }

  async diff(ws: Workspace, file?: string): Promise<string> {
    const cl = ws.handle['changelist'];
    if (!cl) return '';
    // -du gives unified diff; new files have no revision to diff against, so
    // they are listed separately rather than silently omitted from the review.
    const args = ['diff', '-du', '-c', cl];
    if (file) args.push(join(ws.root, file));
    const r = await p4(ws.root, args);

    const opened = await p4(ws.root, ['-ztag', 'opened', '-c', cl]);
    const adds = parseTagged(opened.stdout)
      .filter((rec) => rec['action'] === 'add')
      .map((rec) => rec['clientFile'] ?? '')
      .filter(Boolean);

    const addSection =
      adds.length > 0
        ? `\n--- new files in change ${cl} ---\n${adds.map((a) => `+ ${a}`).join('\n')}\n`
        : '';
    return `${r.stdout}${addSection}`;
  }

  async syncLatest(ws: Workspace): Promise<{ conflicts: readonly string[] }> {
    const sync = await p4(ws.root, ['sync'], this.#config.syncTimeoutMs);
    if (sync.code !== 0 && !/up-to-date/i.test(sync.stderr)) {
      throw new Error(sync.stderr.trim() || 'p4 sync failed');
    }
    const cl = ws.handle['changelist'];
    if (!cl) return { conflicts: [] };

    await p4(ws.root, ['resolve', '-am', '-c', cl]);
    const remaining = await p4(ws.root, ['-ztag', 'resolve', '-n', '-c', cl]);
    // `p4 resolve -n` exits non-zero when there is nothing left to resolve,
    // which is the success case here.
    if (remaining.code !== 0) return { conflicts: [] };
    return { conflicts: unresolvedPaths(remaining.stdout) };
  }

  async publish(ws: Workspace): Promise<PublishResult> {
    const cl = ws.handle['changelist'];
    if (!cl) return { ok: false, detail: 'this workspace has no changelist to submit' };

    const submit = await p4(ws.root, ['submit', '-c', cl], this.#config.submitTimeoutMs);
    if (submit.code !== 0) {
      const detail = submit.stderr.trim() || submit.stdout.trim() || 'p4 submit failed';
      return { ok: false, detail };
    }
    const m = /Change (\d+) submitted/.exec(submit.stdout);
    return {
      ok: true,
      ...(m?.[1] === undefined ? {} : { ref: m[1] }),
      detail: `submitted change ${m?.[1] ?? cl}`,
    };
  }

  /**
   * Give a slot back.
   *
   * A `published` release is checked against the server before the changelist is
   * reverted. Trusting the caller here would mean a bug elsewhere could revert
   * files that were never submitted — and unlike git, there is no local commit
   * left to recover them from.
   */
  async release(ws: Workspace, reason: ReleaseReason): Promise<void> {
    const slot = ws.handle['slot'];
    const cl = ws.handle['changelist'];

    if (reason === 'published' && cl) {
      const described = await p4(ws.root, ['-ztag', 'describe', '-s', cl]);
      const status = parseTagged(described.stdout)[0]?.['status'];
      if (status !== 'submitted') {
        throw new Error(
          `refusing to release ${ws.id} as published: change ${cl} is "${status ?? 'unknown'}", not submitted. ` +
            `Use reason "discarded" to throw the work away deliberately.`,
        );
      }
    }

    if (reason === 'discarded' && cl) {
      await p4(ws.root, ['revert', '-c', cl, '//...']);
      await p4(ws.root, ['change', '-d', cl]);
    }

    if (slot !== undefined) {
      // Whatever the task left behind — build output, a venv — outlives the
      // revert, so the next task in this slot must not pay for setup again.
      this.#leases.markUsed(slot);
      this.#leases.release(slot);
    }
  }

  // ----------------------------------------------------------------- doctor

  async probe(): Promise<{ available: boolean; issues: readonly DoctorCheck[] }> {
    const issues: DoctorCheck[] = [];

    const version = await p4(this.#project, ['-V'], 10_000);
    if (version.code !== 0) {
      issues.push({
        id: 'vcs.p4.binary',
        status: 'fail',
        detail: 'the `p4` command is not on PATH',
        fix: {
          command: 'winget install --id Perforce.P4V',
          automatable: false,
          reason: 'Installing system software is the user’s call.',
        },
      });
      return { available: false, issues };
    }

    const login = await p4(this.#project, ['login', '-s'], 15_000);
    if (login.code !== 0) {
      issues.push({
        id: 'vcs.p4.login',
        status: 'fail',
        detail: login.stderr.trim() || 'not logged in to the Perforce server',
        fix: {
          command: 'p4 login',
          automatable: false,
          reason: 'Entering a password is something only the user can do.',
        },
      });
      return { available: false, issues };
    }

    if (this.#config.poolRoot.length === 0) {
      issues.push({
        id: 'vcs.p4.poolRoot',
        status: 'fail',
        detail: 'plugins.p4.poolRoot is not set, so there is nowhere to put the workspace pool',
        fix: {
          command: 'pied config set plugins.p4.poolRoot <a directory with room for one full sync per slot>',
          automatable: false,
          reason: 'Only the user knows which drive has the space for it.',
        },
      });
      return { available: false, issues };
    }

    const missing: number[] = [];
    for (let i = 0; i < this.#config.poolSize; i++) {
      if (!existsSync(join(this.#slotRoot(i), '.p4config'))) missing.push(i + 1);
    }
    if (missing.length > 0) {
      issues.push({
        id: 'vcs.p4.pool',
        status: 'fail',
        detail: `pool slots not provisioned: ${missing.join(', ')} of ${this.#config.poolSize}`,
        fix: {
          command: 'pied vcs setup',
          automatable: false,
          reason:
            'The first sync of a Perforce depot can be tens of gigabytes and many minutes — start it deliberately, not as a side effect.',
        },
      });
      return { available: false, issues };
    }

    const used = Object.keys(this.#leases.read()).length;
    issues.push({
      id: 'vcs.p4.pool',
      status: 'pass',
      detail: `${this.#config.poolSize - used} of ${this.#config.poolSize} workspaces free`,
    });
    return { available: true, issues };
  }
}

/**
 * Claim a directory only when it really is inside a Perforce client.
 *
 * `p4 info` succeeds anywhere the environment points at a server, so it says
 * nothing about *this* directory. `p4 where` on the directory itself is the
 * question that matters: does the current client map it?
 */
async function isInsideClient(dir: string): Promise<boolean> {
  const where = await p4(dir, ['where', './...'], 15_000);
  if (where.code !== 0) return false;
  return where.stdout.trim().length > 0 && !/not in client view/i.test(where.stdout);
}

export default defineVcs({
  async detect(dir: string): Promise<boolean> {
    // git is registered first, so a directory that is both stays with git. That
    // is the right default: a Perforce depot with a git mirror is still a git
    // checkout to everything else in the toolchain.
    if (existsSync(join(dir, '.git'))) return false;
    return isInsideClient(dir);
  },
  createProvider(host: PluginHostApi): WorkspaceProvider {
    return new P4PoolProvider(host);
  },
});

/** Exported for tests: read a `.p4config` back. */
export function readSlotClient(root: string): string | undefined {
  try {
    return /P4CLIENT=(\S+)/.exec(readFileSync(join(root, '.p4config'), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}
