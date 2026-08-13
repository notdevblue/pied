import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeaseStore } from '../src/leases.js';

/**
 * The pool's bookkeeping, without a Perforce server.
 *
 * The parts that can lose work are the lease ledger and the release path, and
 * neither needs a server to be wrong. `p4` itself is mocked so these run
 * anywhere — a test that only passes when someone is logged in to a depot is a
 * test that stops being run.
 */

const calls: { args: readonly string[]; cwd: string }[] = [];
let responses: Record<string, { code: number; stdout: string; stderr: string }> = {};

vi.mock('../src/p4.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/p4.js')>();
  return {
    ...actual,
    p4: async (cwd: string, args: readonly string[]) => respond(cwd, args),
    // Mocked too: a path that spawns p4 directly would reach the user's depot.
    p4Input: async (cwd: string, args: readonly string[]) => respond(cwd, args),
  };
});

function respond(cwd: string, args: readonly string[]) {
  calls.push({ cwd, args });
  const joined = args.join(' ');
  const key = args.filter((a) => !a.startsWith('-')).join(' ');
  for (const [prefix, response] of Object.entries(responses)) {
    if (key.startsWith(prefix) || joined.includes(prefix)) return response;
  }
  return { code: 0, stdout: '', stderr: '' };
}

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

describe('lease ledger', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pied-lease-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('survives a restart, because a forgotten lease double-lends a slot', () => {
    const first = new LeaseStore(dir);
    first.claim('0', { taskId: 'bug-1', changelist: '100', acquiredAt: 'now' });

    // A fresh instance is what a restarted daemon gets.
    const second = new LeaseStore(dir);
    expect(second.slotFor('bug-1')).toBe('0');
    expect(Object.keys(second.read())).toEqual(['0']);
  });

  it('frees the slot on release', () => {
    const store = new LeaseStore(dir);
    store.claim('1', { taskId: 'bug-2', changelist: '101', acquiredAt: 'now' });
    store.release('1');
    expect(store.slotFor('bug-2')).toBeUndefined();
    expect(new LeaseStore(dir).read()).toEqual({});
  });

  it('treats an unreadable ledger as empty rather than throwing', () => {
    // A torn file must not stop the daemon from booting.
    writeFileSync(join(dir, 'leases.json'), '{ not json', 'utf8');
    expect(new LeaseStore(dir).read()).toEqual({});
  });
});

describe('pool', () => {
  let base: string;
  let poolRoot: string;

  function makeProvider(poolSize: number, opts: { provisioned?: number } = {}) {
    const provisioned = opts.provisioned ?? poolSize;
    for (let i = 0; i < provisioned; i++) {
      const root = join(poolRoot, `ws${String(i + 1).padStart(2, '0')}`);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, '.p4config'), `P4CLIENT=t_pied_${String(i + 1).padStart(2, '0')}\n`);
    }
    return { poolRoot, poolSize, base };
  }

  beforeEach(() => {
    calls.length = 0;
    responses = {};
    base = mkdtempSync(join(tmpdir(), 'pied-pool-'));
    poolRoot = join(base, 'pool');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  async function provider(poolSize: number, provisioned?: number) {
    const cfg = makeProvider(poolSize, provisioned === undefined ? {} : { provisioned });
    const mod = await import('../src/index.js');
    return mod.default.createProvider({
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      config: { poolRoot: cfg.poolRoot, poolSize: cfg.poolSize, clientPrefix: 't' },
      secrets: { async get() { return undefined; } },
      paths: { projectDir: base, pluginDir: base, dataDir: join(base, 'data'), cacheDir: base },
    });
  }

  it('reports free slots so a plan can warn before it dispatches', async () => {
    responses = { 'change -o': ok('Description:\n\t<enter description here>\n'), 'change -i': ok('Change 500 created.') };
    const p = await provider(2);
    expect(await p.capacity()).toEqual({ available: 2, total: 2 });
    await p.acquire('bug-1');
    expect(await p.capacity()).toEqual({ available: 1, total: 2 });
  });

  it('hands the same task its own slot back, which is the restart path', async () => {
    responses = { 'change -o': ok('Description:\n'), 'change -i': ok('Change 501 created.') };
    const p = await provider(2);
    const first = await p.acquire('bug-1');
    const again = await p.acquire('bug-1');
    expect(again.root).toBe(first.root);
    expect(again.handle['changelist']).toBe(first.handle['changelist']);
    // No second changelist was created for the same task.
    expect(calls.filter((c) => c.args.join(' ').includes('change -i'))).toHaveLength(1);
  });

  it('refuses to over-lend, and says what to do about it', async () => {
    responses = { 'change -o': ok('Description:\n'), 'change -i': ok('Change 502 created.') };
    const p = await provider(1);
    await p.acquire('bug-1');
    await expect(p.acquire('bug-2')).rejects.toThrow(/all 1 Perforce workspaces are in use/);
    await expect(p.acquire('bug-2')).rejects.toThrow(/poolSize/);
  });

  it('refuses a slot that was never provisioned instead of syncing on demand', async () => {
    // Silently provisioning here would turn a dispatch into a multi-gigabyte
    // sync with no warning.
    const p = await provider(2, 1);
    responses = { 'change -o': ok('Description:\n'), 'change -i': ok('Change 503 created.') };
    await p.acquire('bug-1');
    await expect(p.acquire('bug-2')).rejects.toThrow(/pied vcs setup/);
  });

  it('refuses to release as published when the change was never submitted', async () => {
    // Unlike git there is no local commit to recover from, so reverting a
    // pending change on a caller's say-so would destroy the only copy.
    responses = {
      'change -o': ok('Description:\n'),
      'change -i': ok('Change 504 created.'),
      'describe -s': ok('... change 504\n... status pending\n'),
    };
    const p = await provider(1);
    const ws = await p.acquire('bug-1');
    await expect(p.release(ws, 'published')).rejects.toThrow(/not submitted/);
    // The lease is still held, so the work is still findable.
    expect(await p.capacity()).toEqual({ available: 0, total: 1 });
  });

  it('releases as published once the server agrees it is submitted', async () => {
    responses = {
      'change -o': ok('Description:\n'),
      'change -i': ok('Change 505 created.'),
      'describe -s': ok('... change 505\n... status submitted\n'),
    };
    const p = await provider(1);
    const ws = await p.acquire('bug-1');
    await p.release(ws, 'published');
    expect(await p.capacity()).toEqual({ available: 1, total: 1 });
  });

  it('reverts and deletes the changelist when work is discarded', async () => {
    responses = { 'change -o': ok('Description:\n'), 'change -i': ok('Change 506 created.') };
    const p = await provider(1);
    const ws = await p.acquire('bug-1');
    calls.length = 0;
    await p.release(ws, 'discarded');

    const issued = calls.map((c) => c.args.join(' '));
    // Each slot call names its client with `-c`, so match within the command.
    expect(issued.some((a) => a.includes('revert -c 506'))).toBe(true);
    expect(issued.some((a) => a.includes('change -d 506'))).toBe(true);
    expect(await p.capacity()).toEqual({ available: 1, total: 1 });
  });

  it('reports changed files as workspace-relative posix paths', async () => {
    const slot = join(poolRoot, 'ws01');
    responses = {
      'change -o': ok('Description:\n'),
      'change -i': ok('Change 507 created.'),
      'opened -c': ok(
        `... depotFile //depot/a.cpp\n... clientFile ${join(slot, 'src', 'a.cpp')}\n... action edit\n`,
      ),
    };
    const p = await provider(1);
    const ws = await p.acquire('bug-1');
    expect(await p.changedFiles(ws)).toEqual(['src/a.cpp']);
  });
});
