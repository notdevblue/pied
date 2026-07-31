import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type Runtime } from '../src/runtime.js';
import { bundledPluginsDir } from '../src/paths.js';
import type { StatusSnapshot, TaskSpec } from '@pied/shared';

/**
 * The Phase 1 acceptance path, end to end, against a real git repository.
 *
 * The model is faked (see fixtures/plugins/provider-fake) but everything else is
 * real: the plugin loader, the worktree provider, the guard, the state machine,
 * the event log, and the command bus with its origin policy. What this proves is
 * the part most likely to break silently — that a blocked push really is blocked
 * and that an approved one really reaches the remote.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plugins');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function posix(p: string): string {
  return p.replace(/\\/g, '/');
}

interface Sandbox {
  readonly base: string;
  readonly work: string;
  readonly origin: string;
  readonly home: string;
  readonly logPath: string;
  readonly branch: string;
}

function makeSandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), 'pied-it-'));
  const origin = join(base, 'origin.git');
  const work = join(base, 'work');
  const home = join(base, 'home');

  execFileSync('git', ['init', '--bare', origin], { windowsHide: true });
  execFileSync('git', ['init', work], { windowsHide: true });
  git(work, ['config', 'user.email', 'pied@test.local']);
  git(work, ['config', 'user.name', 'Pied Test']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(work, 'README.md'), '# fixture\n', 'utf8');
  git(work, ['add', '-A']);
  git(work, ['commit', '-m', 'initial']);
  git(work, ['remote', 'add', 'origin', posix(origin)]);
  const branch = git(work, ['rev-parse', '--abbrev-ref', 'HEAD']);
  git(work, ['push', '-u', 'origin', branch]);

  return { base, work, origin, home, logPath: join(base, 'events.sqlite'), branch };
}

async function waitFor<T>(
  read: () => Promise<T>,
  predicate: (v: T) => boolean,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await read();
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}; last = ${JSON.stringify(last)}`);
}

function agentOf(s: StatusSnapshot, agentId: string) {
  const a = s.agents.find((x) => x.agentId === agentId);
  if (!a) throw new Error(`no agent ${agentId} in snapshot`);
  return a;
}

const TASK: TaskSpec = {
  taskId: 'bug-42',
  title: 'add a greeting',
  instruction: 'add greeting.txt',
  provider: 'fake',
};

describe('engine end to end', () => {
  let sandbox: Sandbox;
  let runtime: Runtime | undefined;
  const savedHome = process.env['PIED_HOME'];
  const savedScript = process.env['PIED_FAKE_SCRIPT'];

  beforeEach(() => {
    sandbox = makeSandbox();
    process.env['PIED_HOME'] = sandbox.home;
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    if (savedHome === undefined) delete process.env['PIED_HOME'];
    else process.env['PIED_HOME'] = savedHome;
    if (savedScript === undefined) delete process.env['PIED_FAKE_SCRIPT'];
    else process.env['PIED_FAKE_SCRIPT'] = savedScript;
    rmSync(sandbox.base, { recursive: true, force: true });
  });

  async function boot(): Promise<Runtime> {
    runtime = await createRuntime({
      projectDir: sandbox.work,
      eventLogPath: sandbox.logPath,
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });
    return runtime;
  }

  it('asks, gets answered, blocks a push, and publishes only after approval', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-1' },
      { kind: 'ask', question: 'What should the greeting say?', options: ['hi', 'hello'] },
      { kind: 'write', path: 'greeting.txt', content: 'hello from pied\n' },
      // The agent tries to publish on its own. This must not reach the remote.
      { kind: 'bash', command: 'cd . && git push origin HEAD' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');

    // --- mid-run question round trip ------------------------------------
    const blocked = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the agent to ask a question',
    );
    const pending = agentOf(blocked, agentId).pending[0]!;
    expect(pending.kind).toBe('ask');
    expect(pending.text).toContain('greeting');
    expect(agentOf(blocked, agentId).state).toBe('BLOCKED_ON_USER');

    await rt.bus.execute(
      { type: 'agent.answer', agentId, requestId: pending.requestId, text: 'hello' },
      'cli',
    );

    // --- the agent finishes and parks for review ------------------------
    const ready = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to finish and await approval',
    );
    expect(agentOf(ready, agentId).changedFiles).toContain('greeting.txt');

    // --- the blocked push is visible in the log -------------------------
    const denials = rt.engine.events(0).filter((e) => e.event.type === 'guard.denied');
    expect(denials, 'the attempted push should be recorded, not silently dropped').toHaveLength(1);

    // ...and nothing reached the remote.
    expect(git(sandbox.origin, ['branch', '--list', 'pied/bug-42'])).toBe('');

    // --- MCP cannot approve --------------------------------------------
    await expect(
      rt.bus.execute({ type: 'publish.approve', agentId }, 'mcp'),
    ).rejects.toThrow(/not available to the mcp surface/);
    expect(git(sandbox.origin, ['branch', '--list', 'pied/bug-42'])).toBe('');

    // --- a person approves ----------------------------------------------
    const result = await rt.bus.execute({ type: 'publish.approve', agentId }, 'cli');
    expect(result.ok, result.detail).toBe(true);

    expect(git(sandbox.origin, ['branch', '--list', 'pied/bug-42'])).toContain('pied/bug-42');
    const published = await rt.engine.status();
    expect(agentOf(published, agentId).state).toBe('PUBLISHED');

    // The approval is durable and attributable.
    const approvals = rt.engine.events(0).filter((e) => e.event.type === 'publish.approved');
    expect(approvals).toHaveLength(1);
  });

  it('orphans an unresumable agent across a daemon restart and keeps its workspace', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-2' },
      { kind: 'write', path: 'work-in-progress.txt', content: 'half done\n' },
      { kind: 'ask', question: 'Should I keep going?' },
      { kind: 'done' },
    ]);

    const first = await boot();
    const { agentId } = await first.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    await waitFor(
      () => first.engine.status(),
      (s) => agentOf(s, agentId).state === 'BLOCKED_ON_USER',
      'the agent to block on a question',
    );
    const worktree = agentOf(await first.engine.status(), agentId).workspaceRoot!;
    expect(existsSync(join(worktree, 'work-in-progress.txt'))).toBe(true);

    // Simulate the daemon dying: drop everything without discarding the agent.
    await first.dispose();
    runtime = undefined;

    // A fresh process replays the same log.
    const second = await boot();
    const after = agentOf(await second.engine.status(), agentId);

    // The fake provider declares resume:false, so re-attach is impossible. It
    // must surface as ORPHANED rather than looking live or vanishing.
    expect(after.state).toBe('ORPHANED');
    // The unpublished work is still on disk and still leased.
    expect(existsSync(join(worktree, 'work-in-progress.txt'))).toBe(true);
    expect(after.workspaceRoot).toBe(worktree);

    // Talking to it fails with an actionable message rather than a null deref.
    await expect(
      second.bus.execute(
        { type: 'agent.answer', agentId, requestId: 'req-1', text: 'yes' },
        'cli',
      ),
    ).rejects.toThrow(/orphaned/i);
  });

  it('refuses to release a workspace as published when nothing was pushed', async () => {
    // Guards the path where a bug elsewhere could delete a worktree holding the
    // only copy of an unpublished change.
    const rt = await boot();
    const vcs = await rt.registry.detectVcs(sandbox.work);
    expect(vcs?.id).toBe('git');

    const ws = await vcs!.provider.acquire('never-published');
    await expect(vcs!.provider.release(ws, 'published')).rejects.toThrow(/does not exist/);
    await vcs!.provider.release(ws, 'discarded');
  });
});
