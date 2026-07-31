import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PluginHostApi, WorkspaceProvider } from '@pied/plugin-api';
import plugin, { parseWorktrees } from '../src/index.js';

/**
 * Where an agent's checkout lands.
 *
 * The default is under PIED_HOME, which is on the system drive — the one place a
 * user with a large repository and a small C: cannot afford several copies of it.
 * These tests run real git, because the failure that matters is not "the string
 * was wrong" but "git refused the worktree".
 */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

describe('parseWorktrees', () => {
  it('pairs each worktree with its branch and leaves a detached one unnamed', () => {
    const porcelain = [
      'worktree /repo',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /pool/t-1',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/pied/t-1',
      '',
      'worktree /pool/loose',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      '',
    ].join('\n');

    expect(parseWorktrees(porcelain)).toEqual([
      { path: '/repo', branch: 'main' },
      { path: '/pool/t-1', branch: 'pied/t-1' },
      { path: '/pool/loose' },
    ]);
  });
});

describe('worktreeRoot', () => {
  let base: string;
  let repo: string;

  function provider(worktreeRoot?: string): WorkspaceProvider {
    const host: PluginHostApi = {
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      config: worktreeRoot === undefined ? {} : { worktreeRoot },
      secrets: { async get() { return undefined; } },
      paths: {
        projectDir: repo,
        pluginDir: base,
        dataDir: join(base, 'plugin-data'),
        cacheDir: join(base, 'cache'),
      },
    };
    return plugin.createProvider(host);
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pied-wt-'));
    repo = join(base, 'work');
    execFileSync('git', ['init', repo], { windowsHide: true });
    git(repo, ['config', 'user.email', 'pied@test.local']);
    git(repo, ['config', 'user.name', 'Pied Test']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['commit', '--allow-empty', '-m', 'initial']);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('defaults to the plugin data directory, so an unconfigured install is unchanged', async () => {
    const ws = await provider().acquire('bug-1');
    expect(ws.root).toBe(join(base, 'plugin-data', 'worktrees', 'bug-1'));
    expect(existsSync(ws.root)).toBe(true);
  });

  it('puts the worktree under the configured root', async () => {
    const root = join(base, 'elsewhere');
    const ws = await provider(root).acquire('bug-1');
    expect(ws.root).toBe(join(root, 'bug-1'));
    expect(existsSync(join(ws.root, '.git'))).toBe(true);
  });

  it('reuses an existing worktree under the configured root rather than re-adding it', async () => {
    // The restart path: the daemon comes back still holding the lease.
    const root = join(base, 'elsewhere');
    const first = await provider(root).acquire('bug-1');
    const again = await provider(root).acquire('bug-1');
    expect(again.root).toBe(first.root);
    expect(again.fresh).toBe(false);
  });

  it('warns when the root moved out from under a worktree that still exists', async () => {
    // `acquire` looks for a worktree where the *current* root would put it, so a
    // root changed while an agent held one sends it down the fresh branch, where
    // `worktree add -B` fails: that branch is checked out at the old path. The
    // work is still on disk, so this is a warning — but it names the old path,
    // because pointing the root back at it is one of the two ways out.
    const oldRoot = join(base, 'old');
    const held = await provider(oldRoot).acquire('bug-1');

    const probe = await provider(join(base, 'new')).probe();
    const check = probe.issues.find((i) => i.id === 'vcs.git.worktreeRoot');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain(held.root);
    expect(check?.fix?.command).toBe(`pied config set plugins.git.worktreeRoot ${oldRoot}`);
    // Discarding the agent instead throws work away, so an agent must not pick.
    expect(check?.fix?.automatable).toBe(false);
  });

  it('says nothing about the root when every worktree is where it belongs', async () => {
    const root = join(base, 'elsewhere');
    await provider(root).acquire('bug-1');
    const probe = await provider(root).probe();
    expect(probe.issues.some((i) => i.id === 'vcs.git.worktreeRoot')).toBe(false);
  });
});
