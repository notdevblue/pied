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
import {
  openedLocalPaths,
  p4,
  p4Input,
  parseTagged,
  runCommand,
  slotName,
  unresolvedPaths,
} from './p4.js';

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
  /**
   * Run this instead of native `p4 submit` to publish a slot's changelist.
   * The slot's `P4CLIENT` is injected and `P4CONFIG` neutralised so an external
   * wrapper lands in the slot's client. Unset = native submit.
   */
  readonly publishCommand?: string;
  /**
   * Description for the changelist each agent works in, with `{task}` replaced.
   * Defaults to `pied: {task}`. A project whose submit path expects a tagged
   * first line (an author tag, a marker) sets it here.
   */
  readonly changelistDescription?: string;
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
    ...(str('publishCommand') === undefined ? {} : { publishCommand: str('publishCommand')! }),
    ...(str('changelistDescription') === undefined
      ? {}
      : { changelistDescription: str('changelistDescription')! }),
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

  /** The client the project itself is checked out in — the pool mirrors it. */
  async #currentClient(): Promise<string> {
    const r = await p4(this.#project, ['-ztag', 'info']);
    return parseTagged(r.stdout)[0]?.['clientName'] ?? (await this.#user());
  }

  /**
   * What each slot's client is copied from and named after.
   *
   * Defaulting to the current client is what makes the pool follow the shop's
   * naming (`<user>_<host>_<project>_<stream>` becomes `..._pied_NN`) and carry
   * the working stream — a bare `p4 client -o` would give a nameless default view
   * and a pool nobody can identify among a shared account's clients.
   */
  async #baseClient(): Promise<string> {
    return this.#config.clientTemplate ?? (await this.#currentClient());
  }

  async #clientName(index: number): Promise<string> {
    const base = this.#config.clientPrefix ?? (await this.#baseClient());
    return slotName(base, index);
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

      // Converge, not skip: an existing client may carry a stale root or the
      // wrong (default) view from an earlier setup, and re-running is how a user
      // fixes that. `client -i` creates or updates, so this is idempotent in the
      // sense the setup contract means — it lands on the intended spec.
      const created = await this.#createClient(client, root);
      if (!created.ok) return fail(`client ${client}`, created.detail);

      // The .p4config names the client for an agent's own p4 commands, which run
      // from a shell that reads it. Pied's own calls name the client explicitly.
      writeFileSync(join(root, '.p4config'), `P4CLIENT=${client}\n`, 'utf8');

      const sync = await this.#p4c(root, client, ['sync'], this.#config.syncTimeoutMs);
      if (sync.code !== 0 && !/up-to-date/i.test(sync.stderr)) {
        return fail(`sync ${client}`, sync.stderr.trim() || sync.stdout.trim());
      }
      steps.push({ label: `slot ${i + 1}`, ok: true, detail: `${client} at ${root}` });
    }

    return { ok: true, steps };
  }

  async #createClient(client: string, root: string): Promise<{ ok: boolean; detail: string }> {
    const template = await this.#baseClient();
    const stream = await this.#streamOf(template);

    if (stream) {
      // A stream client's view is server-computed. Name it, root it, set the
      // stream, and drop the View — handing `client -i` a manual View on a stream
      // client is rejected, and the default view would map the wrong depot.
      const spec = await p4(this.#project, ['client', '-o', client]);
      if (spec.code !== 0) return { ok: false, detail: spec.stderr.trim() || 'p4 client -o failed' };
      const body = spec.stdout
        .replace(/\nView:[\s\S]*$/, '\n')
        .replace(/^Stream:.*\n/m, '')
        .replace(/^Root:.*$/m, `Root:\t${root}`);
      const text = `${body}Stream:\t${stream}\n`;
      const applied = await p4Input(this.#project, ['client', '-i'], text);
      return applied.code === 0
        ? { ok: true, detail: `stream client on ${stream}` }
        : { ok: false, detail: applied.stderr.trim() || 'p4 client -i failed' };
    }

    // Classic client: copy the template's view and repoint its client side.
    const spec = await p4(this.#project, ['client', '-o', '-t', template, client]);
    if (spec.code !== 0) return { ok: false, detail: spec.stderr.trim() || 'p4 client -o failed' };
    const text = spec.stdout
      .split('\n')
      .map((line) => (/^Root:/.test(line) ? `Root:\t${root}` : line))
      .join('\n')
      .replaceAll(`//${template}/`, `//${client}/`);

    const applied = await p4Input(this.#project, ['client', '-i'], text);
    return applied.code === 0
      ? { ok: true, detail: 'created' }
      : { ok: false, detail: applied.stderr.trim() || 'p4 client -i failed' };
  }

  async #streamOf(client: string): Promise<string | undefined> {
    const r = await p4(this.#project, ['-ztag', 'client', '-o', client]);
    // `p4 -ztag client -o` splits into more than one record when a field like
    // Description is empty, and Stream is not in the first, so scan all of them.
    for (const rec of parseTagged(r.stdout)) {
      const s = rec['Stream'];
      if (s !== undefined && s.length > 0) return s;
    }
    return undefined;
  }

  /**
   * A slot p4 call, with the slot's client named on the command line.
   *
   * The `.p4config` in a slot root selects the client only when a spawned `p4`
   * actually reads it — and it does not when the machine's P4CONFIG resolves to
   * an absolute path, which p4 then reads regardless of where the command runs.
   * The command-line `-c` is the one selector nothing overrides, so every call
   * that must land in a slot's own client goes through here.
   */
  #p4c(root: string, client: string, args: readonly string[], timeoutMs?: number) {
    return p4(root, ['-c', client, ...args], timeoutMs);
  }

  #p4cInput(root: string, client: string, args: readonly string[], input: string) {
    return p4Input(root, ['-c', client, ...args], input);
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

    const client = await this.#clientName(index);
    const sync = await this.#p4c(root, client, ['sync'], this.#config.syncTimeoutMs);
    if (sync.code !== 0 && !/up-to-date/i.test(sync.stderr)) {
      throw new Error(`p4 sync failed for slot ${index + 1}: ${sync.stderr.trim()}`);
    }

    const changelist = await this.#createChangelist(root, client, taskId);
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

  async #createChangelist(root: string, client: string, taskId: string): Promise<string> {
    const spec = await this.#p4c(root, client, ['change', '-o']);
    if (spec.code !== 0) throw new Error(`p4 change -o failed: ${spec.stderr.trim()}`);
    const description = (this.#config.changelistDescription ?? 'pied: {task}').replaceAll(
      '{task}',
      taskId,
    );
    const indented = description
      .split('\n')
      .map((line) => `\t${line}`)
      .join('\n');
    const text = spec.stdout.replace(/^Description:\n(\t.*\n)*/m, `Description:\n${indented}\n`);
    const created = await this.#p4cInput(root, client, ['change', '-i'], text);
    const m = /Change (\d+) created/.exec(created.stdout);
    if (!m?.[1]) {
      throw new Error(`could not create a changelist: ${created.stderr.trim() || created.stdout.trim()}`);
    }
    return m[1];
  }

  async changedFiles(ws: Workspace): Promise<readonly string[]> {
    const cl = ws.handle['changelist'];
    if (!cl) return [];
    const opened = await this.#p4c(ws.root, ws.id, ['-ztag', 'opened', '-c', cl]);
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
    const r = await this.#p4c(ws.root, ws.id, args);

    const opened = await this.#p4c(ws.root, ws.id, ['-ztag', 'opened', '-c', cl]);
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
    const sync = await this.#p4c(ws.root, ws.id, ['sync'], this.#config.syncTimeoutMs);
    if (sync.code !== 0 && !/up-to-date/i.test(sync.stderr)) {
      throw new Error(sync.stderr.trim() || 'p4 sync failed');
    }
    const cl = ws.handle['changelist'];
    if (!cl) return { conflicts: [] };

    await this.#p4c(ws.root, ws.id, ['resolve', '-am', '-c', cl]);
    const remaining = await this.#p4c(ws.root, ws.id, ['-ztag', 'resolve', '-n', '-c', cl]);
    // `p4 resolve -n` exits non-zero when there is nothing left to resolve,
    // which is the success case here.
    if (remaining.code !== 0) return { conflicts: [] };
    return { conflicts: unresolvedPaths(remaining.stdout) };
  }

  async publish(ws: Workspace): Promise<PublishResult> {
    const cl = ws.handle['changelist'];
    if (!cl) return { ok: false, detail: 'this workspace has no changelist to submit' };

    const result = this.#config.publishCommand
      ? await this.#publishViaCommand(ws, cl)
      : await this.#publishNative(ws, cl);

    // A submit renumbers the changelist on a busy depot, so what reached the
    // depot is not the number the lease holds. Record the real one, or
    // `release('published')` verifies a change that no longer exists as pending
    // and refuses to free the slot. Publishing changes HOW, never the
    // postcondition `release` checks — this keeps that postcondition reachable.
    if (result.ok && result.ref && result.ref !== cl) {
      const slot = ws.handle['slot'];
      if (slot !== undefined) {
        const lease = this.#leases.read()[slot];
        if (lease) this.#leases.claim(slot, { ...lease, changelist: result.ref });
      }
    }
    return result;
  }

  async #publishNative(ws: Workspace, cl: string): Promise<PublishResult> {
    const submit = await this.#p4c(ws.root, ws.id, ['submit', '-c', cl], this.#config.submitTimeoutMs);
    if (submit.code !== 0) {
      return { ok: false, detail: submit.stderr.trim() || submit.stdout.trim() || 'p4 submit failed' };
    }
    const m = /Change (\d+) submitted/.exec(submit.stdout);
    return {
      ok: true,
      ...(m?.[1] === undefined ? {} : { ref: m[1] }),
      detail: `submitted change ${m?.[1] ?? cl}`,
    };
  }

  async #publishViaCommand(ws: Workspace, cl: string): Promise<PublishResult> {
    const command = this.#config
      .publishCommand!.replaceAll('{changelist}', cl)
      .replaceAll('{client}', ws.id)
      .replaceAll('{root}', ws.root);
    const env = await this.#slotEnv(ws.root, ws.id);
    const r = await runCommand(command, {
      cwd: ws.root,
      env,
      timeoutMs: this.#config.submitTimeoutMs,
      onLine: (line) => this.#host.logger.info(`publish ${ws.id}: ${line}`),
    });
    if (r.code !== 0) {
      return { ok: false, detail: (r.stderr.trim() || r.stdout.trim() || 'publish command failed').slice(-800) };
    }
    // The command may have renumbered on submit; ask the depot what landed
    // rather than parsing an arbitrary tool's stdout.
    const ref = (await this.#latestSubmitted(ws.id)) ?? cl;
    return { ok: true, ref, detail: `published change ${ref}` };
  }

  /**
   * The p4 environment a `publishCommand` runs in: the slot's client, and a
   * P4CONFIG filename that matches nothing so a `.p4config` above the command's
   * own working directory cannot override the client back to the user's own.
   */
  async #slotEnv(cwd: string, client: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    const set = await p4(cwd, ['set']);
    for (const line of set.stdout.split('\n')) {
      const m = /^(P4PORT|P4USER|P4CHARSET)=(\S+)/.exec(line.trim());
      if (m?.[1] !== undefined && m[2] !== undefined) env[m[1]] = m[2];
    }
    env['P4CLIENT'] = client;
    env['P4CONFIG'] = 'pied-no-p4config';
    return env;
  }

  async #latestSubmitted(client: string): Promise<string | undefined> {
    const r = await p4(this.#project, ['-ztag', 'changes', '-s', 'submitted', '-m1', '-c', client]);
    return parseTagged(r.stdout)[0]?.['change'];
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
      // publish() records the renumbered CL into the lease; verify that one.
      const submittedCl =
        (slot !== undefined ? this.#leases.read()[slot]?.changelist : undefined) ?? cl;
      const described = await this.#p4c(ws.root, ws.id, ['-ztag', 'describe', '-s', submittedCl]);
      const status = parseTagged(described.stdout)[0]?.['status'];
      if (status !== 'submitted') {
        throw new Error(
          `refusing to release ${ws.id} as published: change ${submittedCl} is "${status ?? 'unknown'}", not submitted. ` +
            `Use reason "discarded" to throw the work away deliberately.`,
        );
      }
    }

    if (reason === 'discarded' && cl) {
      await this.#p4c(ws.root, ws.id, ['revert', '-c', cl, '//...']);
      await this.#p4c(ws.root, ws.id, ['change', '-d', cl]);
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

    // A slot not on the project's stream is a pool that looks provisioned and
    // builds nothing — the empty-default-view trap a bare setup falls into.
    const projectStream = await this.#streamOf(await this.#currentClient());
    if (projectStream !== undefined) {
      for (let i = 0; i < this.#config.poolSize; i++) {
        const slotStream = await this.#streamOf(await this.#clientName(i));
        if (slotStream !== projectStream) {
          issues.push({
            id: 'vcs.p4.pool.stream',
            status: 'warn',
            detail: `slot ${i + 1} is on "${slotStream ?? 'no stream'}", not the project stream ${projectStream}`,
            fix: {
              command: 'pied vcs setup',
              automatable: false,
              reason: 'Reprovisioning re-syncs each slot, which on a game depot is gigabytes.',
            },
          });
        }
      }
    }

    if (this.#config.publishCommand !== undefined) {
      // publishCommand runs with the slot root as its cwd, so a relative path
      // resolves against the synced tree there — not the pied project dir.
      const first = this.#config.publishCommand.trim().split(/\s+/)[0] ?? '';
      if (/[\\/]/.test(first) && !existsSync(resolve(this.#slotRoot(0), first))) {
        issues.push({
          id: 'vcs.p4.publishCommand',
          status: 'warn',
          detail: `publishCommand points at "${first}", which is not in a slot's tree; publish will fail at approval`,
          fix: {
            command: 'pied config set plugins.p4.publishCommand <path to your submit wrapper>',
            automatable: false,
            reason: 'Only the user knows the right submit wrapper for this project.',
          },
        });
      }
    }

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
