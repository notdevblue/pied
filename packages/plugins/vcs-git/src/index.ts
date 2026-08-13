import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  defineVcs,
  type DoctorCheck,
  type PluginHostApi,
  type PublishResult,
  type ReleaseReason,
  type Workspace,
  type WorkspaceCapacity,
  type WorkspaceProvider,
} from '@pied/plugin-api';
import { git, gitOk, gitOut, runCommand } from './git.js';
import { ensurePrePushHook, type HookState } from './hooks.js';

/**
 * Git workspace isolation via `git worktree`.
 *
 * Worktrees live outside the repo, so an agent's scratch space never shows up in
 * the user's `git status`. Where exactly is `worktreeRoot`; the default sits
 * under the plugin's own data directory in PIED_HOME, which is on the system
 * drive and not always where there is room for one full checkout per agent.
 */

function slug(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'task';
}

/**
 * Compare a path against one git printed.
 *
 * `git worktree list --porcelain` reports forward slashes even on Windows, so a
 * raw substring test against a `join()`ed path never matches there and the
 * reuse branch silently becomes "add it again" — which fails, because the branch
 * is already checked out. Drive-letter case can differ too.
 */
function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

function normPath(p: string): string {
  const slashes = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slashes.toLowerCase() : slashes;
}

export interface WorktreeEntry {
  readonly path: string;
  /** Short branch name, or undefined for a detached checkout. */
  readonly branch?: string;
}

/**
 * Parse `git worktree list --porcelain`.
 *
 * Exported and pure because two callers need it for different reasons: `acquire`
 * asks "is this exact path already a worktree", and `probe` asks "are any of my
 * worktrees somewhere other than where I would put them now".
 */
export function parseWorktrees(stdout: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  let path: string | undefined;
  let branch: string | undefined;
  const flush = (): void => {
    if (path !== undefined) out.push({ path, ...(branch === undefined ? {} : { branch }) });
    path = undefined;
    branch = undefined;
  };
  for (const line of stdout.split('\n')) {
    const text = line.trim();
    if (text.startsWith('worktree ')) {
      flush();
      path = text.slice('worktree '.length);
    } else if (text.startsWith('branch ')) {
      branch = text.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
  }
  flush();
  return out;
}

class GitWorkspaceProvider implements WorkspaceProvider {
  readonly #host: PluginHostApi;
  readonly #remote: string;
  readonly #prefix: string;
  readonly #root: string;
  readonly #publishCommand: string | undefined;

  constructor(host: PluginHostApi) {
    this.#host = host;
    this.#remote = typeof host.config['remote'] === 'string' ? host.config['remote'] : 'origin';
    this.#prefix =
      typeof host.config['branchPrefix'] === 'string' ? host.config['branchPrefix'] : 'pied/';
    this.#publishCommand =
      typeof host.config['publishCommand'] === 'string' && host.config['publishCommand'].length > 0
        ? host.config['publishCommand']
        : undefined;
    const configured = host.config['worktreeRoot'];
    // resolve() rather than the raw value: a relative path in pied.config.json
    // would otherwise land wherever the daemon happened to be started from.
    this.#root =
      typeof configured === 'string' && configured.length > 0
        ? resolve(configured)
        : join(host.paths.dataDir, 'worktrees');
  }

  get #repo(): string {
    return this.#host.paths.projectDir;
  }

  #worktreeRoot(taskId: string): string {
    return join(this.#root, slug(taskId));
  }

  /** Where hooks actually live — shared by every worktree, not per-worktree. */
  async #commonDir(): Promise<string | undefined> {
    const r = await git(this.#repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const out = r.stdout.trim();
    return r.code === 0 && out.length > 0 ? out : undefined;
  }

  async #installHook(): Promise<HookState | undefined> {
    try {
      const common = await this.#commonDir();
      if (common === undefined) return undefined;
      const state = await ensurePrePushHook(common, this.#prefix);
      if (state === 'foreign') {
        this.#host.logger.warn('left an existing pre-push hook alone', { repo: this.#repo });
      }
      return state;
    } catch (err) {
      this.#host.logger.warn('could not install the pre-push hook', {
        reason: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  async capacity(): Promise<WorkspaceCapacity> {
    // Worktrees are cheap and unmetered; nothing to ration.
    return { available: null, total: null };
  }

  async probe(): Promise<{ available: boolean; issues: readonly DoctorCheck[] }> {
    const issues: DoctorCheck[] = [];
    const version = await git(this.#repo, ['--version']);
    if (version.code !== 0) {
      issues.push({
        id: 'vcs.git.binary',
        status: 'fail',
        detail: 'the `git` command is not available on PATH',
        fix: {
          command: 'winget install --id Git.Git',
          automatable: false,
          reason: 'Installing system software is the user’s call.',
        },
      });
      return { available: false, issues };
    }

    if (!(await gitOk(this.#repo, ['rev-parse', '--is-inside-work-tree']))) {
      issues.push({
        id: 'vcs.git.repo',
        status: 'fail',
        detail: `${this.#repo} is not a git work tree`,
        fix: {
          command: 'git init',
          automatable: false,
          reason: 'Creating a repository changes the project layout — confirm with the user first.',
        },
      });
      return { available: false, issues };
    }

    if (!(await gitOk(this.#repo, ['remote', 'get-url', this.#remote]))) {
      issues.push({
        id: 'vcs.git.remote',
        status: 'warn',
        detail: `no remote named "${this.#remote}"; publishing will fail until one exists`,
        fix: {
          command: `git remote add ${this.#remote} <url>`,
          automatable: false,
          reason: 'Only the user knows the correct remote URL.',
        },
      });
    }

    // Installed here as well as on acquire, so `pied doctor` on a cold clone
    // puts it in place rather than only reporting that it is missing.
    const hook = await this.#installHook();
    if (hook === 'foreign') {
      issues.push({
        id: 'vcs.git.prePushHook',
        status: 'warn',
        detail:
          `${this.#repo} already has a pre-push hook that Pied did not write, so it was left alone. ` +
          'Without that hook, an agent on a provider that cannot be guarded — `codex` — can push ' +
          'anywhere it names, not only its own branch.',
        // No command: merging two hooks is editing, and only the user knows
        // what theirs is for.
      });
    } else if (hook === undefined) {
      issues.push({
        id: 'vcs.git.prePushHook',
        status: 'warn',
        detail:
          'could not install the pre-push hook that keeps an agent push on its own branch; ' +
          'see the daemon log for why',
      });
    }

    const stray = await this.#strandedWorktrees();
    if (stray.length > 0) {
      // `acquire` looks for a worktree at the path it would create *now*, so a
      // root that moved under a live agent sends it down the fresh branch, where
      // `worktree add -B` fails because that branch is checked out at the old
      // path. The work is still there, which is why this is a warning and not a
      // failure — but the agent holding it cannot be resumed until the root
      // points back at it or it is discarded.
      const previous = dirname(stray[0]!.path);
      issues.push({
        id: 'vcs.git.worktreeRoot',
        status: 'warn',
        detail:
          `${stray.length} agent worktree(s) are outside worktreeRoot (${this.#root}): ` +
          `${stray.map((w) => w.path).join(', ')} — those agents cannot be resumed from the current root`,
        fix: {
          command: `pied config set plugins.git.worktreeRoot ${previous}`,
          automatable: false,
          reason:
            'Either point the root back at the existing work or discard those agents — which one is the user’s call, and one of them throws work away.',
        },
      });
    }
    return { available: true, issues };
  }

  /**
   * Our worktrees (by branch prefix) that live somewhere the current root would
   * not put them.
   *
   * Paths come back resolved rather than as git printed them: git uses forward
   * slashes even on Windows, and these end up in a `detail` string and in a
   * `pied config set` command the user is expected to read and run next to
   * `this.#root`, which is a platform path.
   */
  async #strandedWorktrees(): Promise<WorktreeEntry[]> {
    const listed = await git(this.#repo, ['worktree', 'list', '--porcelain']);
    if (listed.code !== 0) return [];
    return parseWorktrees(listed.stdout)
      .filter(
        (w) =>
          w.branch?.startsWith(this.#prefix) === true &&
          normPath(dirname(w.path)) !== normPath(this.#root),
      )
      .map((w) => ({ ...w, path: resolve(w.path) }));
  }

  async acquire(taskId: string): Promise<Workspace> {
    const branch = `${this.#prefix}${slug(taskId)}`;
    const root = this.#worktreeRoot(taskId);
    const baseBranch = await this.#currentBranch();

    // Re-acquiring the same task reuses its worktree rather than failing —
    // this is the path a restarted daemon takes when it still holds the lease.
    // Before the worktree exists, so the hook is in place for its first push.
    // Best-effort: a workspace that cannot be provisioned is a real failure and
    // a speed bump that could not be installed is not, so this never throws.
    await this.#installHook();

    const existing = await git(this.#repo, ['worktree', 'list', '--porcelain']);
    const fresh = !parseWorktrees(existing.stdout).some((w) => samePath(w.path, root));
    if (fresh) {
      const add = await git(this.#repo, ['worktree', 'add', '-B', branch, root, 'HEAD']);
      if (add.code !== 0) {
        throw new Error(`git worktree add failed: ${add.stderr.trim() || add.stdout.trim()}`);
      }
    }

    // A new worktree holds tracked files and nothing else — no node_modules, no
    // venv, no build output. A reused one still has whatever the last run left.
    return { id: branch, root, taskId, fresh, handle: { branch, baseBranch, remote: this.#remote } };
  }

  async #currentBranch(): Promise<string> {
    const r = await git(this.#repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const name = r.stdout.trim();
    return r.code === 0 && name && name !== 'HEAD' ? name : 'main';
  }

  async changedFiles(ws: Workspace): Promise<readonly string[]> {
    const r = await git(ws.root, ['status', '--porcelain']);
    if (r.code !== 0) return [];
    const files: string[] = [];
    for (const line of r.stdout.split('\n')) {
      if (line.trim().length === 0) continue;
      const path = line.slice(3);
      // Renames come through as "old -> new"; the new path is what changed.
      const arrow = path.lastIndexOf(' -> ');
      files.push((arrow >= 0 ? path.slice(arrow + 4) : path).replace(/^"|"$/g, ''));
    }

    // Anything already committed on this branch also counts as a change to review.
    const base = ws.handle['baseBranch'] ?? 'main';
    const committed = await git(ws.root, ['diff', '--name-only', `${base}...HEAD`]);
    if (committed.code === 0) {
      for (const f of committed.stdout.split('\n')) {
        if (f.trim().length > 0 && !files.includes(f.trim())) files.push(f.trim());
      }
    }
    return files;
  }

  async diff(ws: Workspace, file?: string): Promise<string> {
    // `add -N` registers untracked files with the index without staging their
    // content, so a brand-new file shows up in the diff as an addition.
    await git(ws.root, ['add', '-A', '-N']);
    const base = ws.handle['baseBranch'] ?? 'main';
    const args = ['diff', base, '--'];
    if (file) args.push(file);
    const r = await git(ws.root, args);
    return r.code === 0 ? r.stdout : `${r.stdout}\n${r.stderr}`;
  }

  async syncLatest(ws: Workspace): Promise<{ conflicts: readonly string[] }> {
    const base = ws.handle['baseBranch'] ?? 'main';
    const remote = ws.handle['remote'] ?? this.#remote;

    if (await gitOk(ws.root, ['remote', 'get-url', remote])) {
      await git(ws.root, ['fetch', remote, base]);
    }

    // Commit anything loose first — rebase refuses to run on a dirty tree, and
    // losing the agent's in-progress work here would be unrecoverable.
    if ((await gitOut(ws.root, ['status', '--porcelain'])).length > 0) {
      await git(ws.root, ['add', '-A']);
      await git(ws.root, ['commit', '-m', `pied: checkpoint before sync (${ws.taskId})`]);
    }

    const target = (await gitOk(ws.root, ['rev-parse', '--verify', `${remote}/${base}`]))
      ? `${remote}/${base}`
      : base;
    const rebase = await git(ws.root, ['rebase', target]);
    if (rebase.code === 0) return { conflicts: [] };

    const unmerged = await git(ws.root, ['diff', '--name-only', '--diff-filter=U']);
    const conflicts = unmerged.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    // Leave the rebase in progress on purpose: aborting would discard the
    // conflict state the user (or the agent) needs in order to resolve it.
    return { conflicts: conflicts.length > 0 ? conflicts : ['<rebase failed>'] };
  }

  async publish(ws: Workspace): Promise<PublishResult> {
    const branch = ws.handle['branch'] ?? ws.id;
    const remote = ws.handle['remote'] ?? this.#remote;

    if (!(await gitOk(ws.root, ['remote', 'get-url', remote]))) {
      return { ok: false, detail: `no remote named "${remote}" to push to` };
    }

    if ((await gitOut(ws.root, ['status', '--porcelain'])).length > 0) {
      await git(ws.root, ['add', '-A']);
      const commit = await git(ws.root, ['commit', '-m', `pied: ${ws.taskId}`]);
      if (commit.code !== 0) {
        return { ok: false, detail: `commit failed: ${commit.stderr.trim()}` };
      }
    }

    const sha = (await git(ws.root, ['rev-parse', 'HEAD'])).stdout.trim();

    // A configured command replaces `git push` — a CI-gated push, or a script
    // that opens a review. It changes HOW the branch lands, not the postcondition
    // `release('published')` checks: the branch must still exist on the remote.
    if (this.#publishCommand !== undefined) {
      const command = this.#publishCommand
        .replaceAll('{branch}', branch)
        .replaceAll('{remote}', remote)
        .replaceAll('{root}', ws.root)
        .replaceAll('{sha}', sha);
      const r = await runCommand(command, {
        cwd: ws.root,
        onLine: (line) => this.#host.logger.info(`publish ${branch}: ${line}`),
      });
      if (r.code !== 0) {
        return { ok: false, detail: (r.stderr.trim() || r.stdout.trim() || 'publish command failed').slice(-800) };
      }
      return { ok: true, ref: sha, detail: `published ${branch} via publishCommand` };
    }

    const push = await git(ws.root, ['push', '-u', remote, `HEAD:refs/heads/${branch}`]);
    if (push.code !== 0) {
      return { ok: false, detail: push.stderr.trim() || push.stdout.trim() || 'push failed' };
    }
    return {
      ok: true,
      ref: sha,
      detail: `pushed ${branch} to ${remote}`,
    };
  }

  /**
   * Giving the workspace back.
   *
   * A `published` release is verified against the remote before anything is
   * removed. Trusting the caller here would mean a bug elsewhere could delete a
   * worktree holding the only copy of an unpushed change.
   */
  async release(ws: Workspace, reason: ReleaseReason): Promise<void> {
    const branch = ws.handle['branch'] ?? ws.id;
    const remote = ws.handle['remote'] ?? this.#remote;

    if (reason === 'published') {
      const onRemote = await gitOk(ws.root, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/remotes/${remote}/${branch}`,
      ]);
      if (!onRemote) {
        throw new Error(
          `refusing to release ${ws.id} as published: ${remote}/${branch} does not exist. ` +
            `Use reason "discarded" to throw the work away deliberately.`,
        );
      }
    }

    await git(this.#repo, ['worktree', 'remove', '--force', ws.root]);
    try {
      rmSync(ws.root, { recursive: true, force: true });
    } catch {
      // worktree remove already handled it
    }
    if (reason === 'discarded') {
      await git(this.#repo, ['branch', '-D', branch]);
    }
    await git(this.#repo, ['worktree', 'prune']);
  }
}

export default defineVcs({
  async detect(dir: string): Promise<boolean> {
    return gitOk(dir, ['rev-parse', '--is-inside-work-tree']);
  },
  createProvider(host: PluginHostApi): WorkspaceProvider {
    return new GitWorkspaceProvider(host);
  },
});
