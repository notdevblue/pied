import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrePushHook, hookBody } from '../src/hooks.js';

/**
 * The pre-push hook, run by git rather than read.
 *
 * A hook nobody has watched refuse anything is decoration. These drive real
 * pushes between two real repositories, which is also the only way to be sure
 * the script is valid `sh` on this platform — a syntax error in a hook is a
 * hook that exits non-zero for every push, or zero for all of them, depending
 * on where the error is.
 */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function tryGit(cwd: string, args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: git(cwd, args) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe('the pre-push hook', () => {
  let base: string;
  let repo: string;
  let origin: string;
  let worktree: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pied-hook-'));
    origin = join(base, 'origin.git');
    repo = join(base, 'work');
    worktree = join(base, 'wt');

    execFileSync('git', ['init', '--bare', origin], { windowsHide: true });
    execFileSync('git', ['init', repo], { windowsHide: true });
    git(repo, ['config', 'user.email', 'pied@test.local']);
    git(repo, ['config', 'user.name', 'Pied Test']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(join(repo, 'README.md'), '# fixture\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'initial']);
    git(repo, ['remote', 'add', 'origin', origin.replace(/\\/g, '/')]);
    git(repo, ['push', '-u', 'origin', git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])]);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  });

  /**
   * The worktree gets a commit of its own, and that is load-bearing.
   *
   * Created at `HEAD` it sits on the same commit as `master`, so pushing it
   * there updates nothing and git never runs `pre-push` at all — the first
   * version of this test passed the hook a push that was never attempted, and
   * read the resulting exit 0 as "allowed".
   */
  async function install(): Promise<void> {
    await ensurePrePushHook(join(repo, '.git'), 'pied/');
    git(repo, ['worktree', 'add', '-B', 'pied/task-1', worktree, 'HEAD']);
    writeFileSync(join(worktree, 'agent-work.txt'), 'from the agent\n', 'utf8');
    git(worktree, ['add', '-A']);
    git(worktree, ['commit', '-m', 'agent work']);
  }

  it('lets an agent push its own branch', async () => {
    await install();
    const r = tryGit(worktree, ['push', 'origin', 'HEAD:refs/heads/pied/task-1']);
    expect(r.ok, r.out).toBe(true);
  });

  /**
   * The case the hook exists for. A bare push lands on the agent's own branch
   * and is fine; this is the one that skips the merge request, and the remote
   * cannot stop it — branch protection is not available on this repository.
   */
  it('refuses a push to the default branch from an agent worktree', async () => {
    await install();
    const r = tryGit(worktree, ['push', 'origin', 'HEAD:refs/heads/master']);
    expect(r.ok, 'the push should have been refused').toBe(false);
    expect(r.out).toContain('refusing to push');
    // And nothing moved.
    expect(git(origin, ['log', '--oneline', '-1', 'master'])).toContain('initial');
  });

  it('leaves the user’s own pushes from the main checkout alone', async () => {
    await install();
    writeFileSync(join(repo, 'more.txt'), 'x\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'second']);
    const r = tryGit(repo, ['push', 'origin', 'HEAD:refs/heads/master']);
    expect(r.ok, r.out).toBe(true);
  });

  /**
   * Written down because it is the honest limit, not a bug to fix later: this
   * is a speed bump. An agent that reads the refusal can read this too.
   */
  it('is bypassed by --no-verify, which is why it is not a gate', async () => {
    await install();
    const r = tryGit(worktree, ['push', '--no-verify', 'origin', 'HEAD:refs/heads/master']);
    expect(r.ok, r.out).toBe(true);
  });

  it('never overwrites a pre-push hook somebody else wrote', async () => {
    const mine = '#!/bin/sh\nexit 0\n';
    writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), mine, 'utf8');
    expect(await ensurePrePushHook(join(repo, '.git'), 'pied/')).toBe('foreign');
    expect(readFileSync(join(repo, '.git', 'hooks', 'pre-push'), 'utf8')).toBe(mine);
  });

  it('rewrites its own, so a changed branch prefix takes effect', async () => {
    expect(await ensurePrePushHook(join(repo, '.git'), 'pied/')).toBe('installed');
    expect(await ensurePrePushHook(join(repo, '.git'), 'agents/')).toBe('ours');
    expect(readFileSync(join(repo, '.git', 'hooks', 'pre-push'), 'utf8')).toContain(
      'refs/heads/agents/*',
    );
  });

  it('names the prefix it will allow, so the refusal is actionable', () => {
    expect(hookBody('wip/')).toContain('refs/heads/wip/*');
  });
});
