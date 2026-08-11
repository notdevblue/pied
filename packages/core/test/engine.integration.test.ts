import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  // The machine layer, so a test that writes its own pied.config.json does not
  // drop the model with it. The engine refuses to start a session without one.
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model' }),
    'utf8',
  );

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
    delete process.env['PIED_FAKE_RESUME'];
    delete process.env['PIED_FAKE_SCRIPT_RESUME'];
    delete process.env['PIED_FAKE_SCREEN'];
    delete process.env['PIED_FAKE_REVIEW'];
    // Windows keeps a directory locked for a moment after a process that had it
    // as its cwd exits — workspace.setup spawns one. Retry rather than fail the
    // test on cleanup.
    rmSync(sandbox.base, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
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

  /**
   * The coupling no file overlap shows, and the limit of what a rebase can do
   * about it under git.
   *
   * Two agents changed different files and were coupled through a function's
   * contract: one dropped a fallback, the other was written to rely on it. Nothing
   * intersected, so `findStaleAgents` returned nothing, both passed their own
   * check, and both reached approval reading "verified". The first half of this
   * test pins the fact that is now on the card instead.
   *
   * The second half pins a limit, not a behaviour anyone wants: `publish` pushes
   * `pied/<task>` and `syncLatest` rebases onto the base branch, so under
   * `vcs-git` the sync brings in none of the work it is a response to. The
   * automatic overlap path has the same hole. What clears the caveat is a check
   * that ran after a sync — never proof the published change was in the tree.
   */
  it('flags a base that moved with no file in common, and does not pretend the sync fixed it', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-settings' },
      { kind: 'write', path: 'settings.txt', content: 'the fallback is gone\n' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const dropped = await rt.bus.execute(
      {
        type: 'agent.dispatch',
        task: { ...TASK, taskId: 'settings', title: 'drop the fallback', validateCommand: 'exit 0' },
      },
      'cli',
    );
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, dropped.agentId).state === 'AWAITING_APPROVAL',
      'the first agent to await approval',
    );

    // A different file on purpose: this is the pair the cheap test cannot see.
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-importer' },
      { kind: 'write', path: 'importer.txt', content: 'relies on the fallback\n' },
      { kind: 'done' },
    ]);
    const relies = await rt.bus.execute(
      {
        type: 'agent.dispatch',
        task: { ...TASK, taskId: 'importer', title: 'rely on the fallback', validateCommand: 'exit 0' },
      },
      'cli',
    );
    const both = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, relies.agentId).state === 'AWAITING_APPROVAL',
      'the second agent to await approval',
    );
    expect(agentOf(both, relies.agentId).staleBasis).toBeUndefined();

    const approved = await rt.bus.execute(
      { type: 'publish.approve', agentId: dropped.agentId },
      'cli',
    );
    expect(approved.ok, approved.detail).toBe(true);

    const behind = await rt.engine.status();
    const second = agentOf(behind, relies.agentId);
    // Untouched by the core, because nothing intersected — and that is the case a
    // person had to catch by reading two diffs.
    expect(second.state).toBe('AWAITING_APPROVAL');
    expect(second.validation).toEqual({ ok: true, command: 'exit 0' });
    expect(second.staleBasis).toEqual({ publishedBy: [dropped.agentId], synced: 0 });

    // And the one that landed cannot be sent round again — its lease is gone and
    // the refusal says why rather than failing on a missing workspace.
    await expect(
      rt.bus.execute({ type: 'agent.rebase', agentId: dropped.agentId }, 'cli'),
    ).rejects.toThrow(/still means to publish/);

    const root = second.workspaceRoot!;
    const result = await rt.bus.execute({ type: 'agent.rebase', agentId: relies.agentId }, 'cli');
    expect(result.ok, result.detail).toBe(true);

    const rechecked = await waitFor(
      () => rt.engine.status(),
      (s) =>
        agentOf(s, relies.agentId).state === 'AWAITING_APPROVAL' &&
        agentOf(s, relies.agentId).staleBasis === undefined,
      'the rebased agent to come back with its check re-run',
    );
    expect(agentOf(rechecked, relies.agentId).validation).toEqual({ ok: true, command: 'exit 0' });
    // The merge is in the log now. It left no trace at all before.
    expect(rt.engine.events(0).filter((e) => e.event.type === 'workspace.synced')).toHaveLength(1);
    // And the limit, side by side with the cleared caveat so neither can be read
    // without the other: the published work is on `pied/settings`, the base branch
    // never moved, and a sync onto it brought nothing in.
    expect(existsSync(join(root, 'settings.txt'))).toBe(false);
    expect(git(sandbox.origin, ['branch', '--list', 'pied/settings'])).toContain('pied/settings');
  });

  /**
   * A tree with a live session on it is not rebased, and the refusal says so.
   *
   * `STALE_ABLE` and `ALLOWED_TRANSITIONS` disagreed: four of the six states on
   * that list cannot reach NEEDS_REBASE, `#safeTransition` skipped the hop in
   * silence, and `#rebase` synced anyway — a `git rebase` under a session that was
   * mid-turn, followed by a message dropped into the middle of that turn. The
   * transition table decides now, and the refusal has to be the kind a person can
   * act on, because "no" with no alternative reads as a bug.
   */
  it('refuses to rebase an agent whose turn is in flight, and says what happens instead', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-mid-turn' },
      { kind: 'write', path: 'half.txt', content: 'in progress\n' },
      { kind: 'ask', question: 'Should I keep going?' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'BLOCKED_ON_USER',
      'the agent to hold a live session',
    );

    // The reason has to be the real one: this agent *does* still mean to publish —
    // it is in `STALE_ABLE` and it records a moved base. What stops the sync is the
    // live session, and saying anything else points at the wrong remedy.
    await expect(
      rt.bus.execute({ type: 'agent.rebase', agentId }, 'cli'),
    ).rejects.toThrow(/turn is in flight/);
    // The alternative, not just the refusal: its own turn ends in its own check.
    await expect(rt.bus.execute({ type: 'agent.rebase', agentId }, 'cli')).rejects.toMatchObject({
      hint: expect.stringContaining('approval card'),
    });

    // And nothing moved: no sync was started behind the refusal.
    expect(rt.engine.events(0).filter((e) => e.event.type === 'workspace.synced')).toHaveLength(0);
    expect(
      rt.engine
        .events(0)
        .filter((e) => e.event.type === 'agent.state' && (e.event as { to: string }).to === 'NEEDS_REBASE'),
    ).toHaveLength(0);
  });

  /**
   * `pied stop` exists because a daemon holds the configuration it booted with, and
   * `doctor` could only answer that with prose telling a person to find a process
   * and kill it. What it must not become is a command that ends five agents' turns
   * inside an unattended loop, so the refusal is the feature and is pinned here.
   */
  it('refuses to stop while a session is live, and names what --force would cost', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-stop' },
      { kind: 'ask', question: 'Should I keep going?' },
      { kind: 'done' },
    ]);

    const rt = await boot();

    // Nothing owns this process — a test, or `pied mcp`. Refusing is why the bus
    // looks the handler up instead of assuming one: a stop that quietly did
    // nothing would be the same false completion this command exists to end.
    await expect(rt.bus.execute({ type: 'daemon.stop' }, 'cli')).rejects.toThrow(
      /owns a stoppable process/,
    );

    let winddowns = 0;
    rt.onStopRequest(() => {
      winddowns += 1;
    });

    // Nothing running: the cold-setup case the doctor fix is automatable for.
    expect((await rt.bus.execute({ type: 'daemon.stop' }, 'cli')).interrupted).toEqual([]);
    expect(winddowns).toBe(1);

    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'BLOCKED_ON_USER',
      'the agent to hold a live session',
    );

    await expect(rt.bus.execute({ type: 'daemon.stop' }, 'cli')).rejects.toThrow(/cut short/);
    expect(winddowns, 'a refused stop must not have wound anything down').toBe(1);

    const forced = await rt.bus.execute({ type: 'daemon.stop', force: true }, 'cli');
    expect(forced.interrupted.map((a) => a.agentId)).toEqual([agentId]);
    // Named rather than counted: "1 agent" says nothing about whose turn is about
    // to be charged for this.
    expect(forced.interrupted[0]!.title).toBe(TASK.title);
    expect(winddowns).toBe(2);

    // Closed to MCP by the policy, so it is refused even once the decision is made.
    await expect(rt.bus.execute({ type: 'daemon.stop', force: true }, 'mcp')).rejects.toThrow(
      /not available to the mcp surface/,
    );
  });

  /**
   * A refusal has to end when what caused it does.
   *
   * PUBLISHING is durable, is absent from `#recoverAgents`'s `revivable`, and has
   * no ORPHANED edge — so a process killed mid-push leaves an agent sitting in it
   * for good. Reading that state as "busy" would make `pied stop` refuse for ever
   * over a push that ended when the process holding it did, and `doctor`'s
   * `config.stale` fix names `pied stop` and is `automatable: true`: a command that
   * can never succeed is the non-terminating loop the fix contract exists to
   * prevent.
   */
  it('lets a stop through after a process died mid-publish', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-mid-publish' },
      { kind: 'write', path: 'shipped.txt', content: 'done\n' },
      { kind: 'done' },
    ]);

    const first = await boot();
    const { agentId } = await first.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    await waitFor(
      () => first.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to reach approval',
    );
    // The transition a process writes before it pushes, and the last thing in the
    // log if it never comes back.
    first.log.append({
      type: 'agent.state',
      agentId,
      from: 'AWAITING_APPROVAL',
      to: 'PUBLISHING',
    });
    await first.dispose();
    runtime = undefined;

    const second = await boot();
    expect(agentOf(await second.engine.status(), agentId).state).toBe('PUBLISHING');
    second.onStopRequest(() => undefined);

    // Nothing in *this* process is publishing, so there is nothing to cut short.
    expect((await second.bus.execute({ type: 'daemon.stop' }, 'cli')).interrupted).toEqual([]);
  });

  /**
   * A sync the process was killed in the middle of.
   *
   * NEEDS_REBASE is durable, was absent from `#recoverAgents`'s `revivable`, and
   * has no ORPHANED edge — so a daemon killed between that transition and the
   * `syncLatest` left the agent resting there for ever, with nothing retrying it
   * and nothing surfacing it. `pied rebase <agentId>` accepting the state is a way
   * out that only works if a person notices.
   *
   * Reviving a *session* was not the answer, and this is why: `#reattach` does not
   * transition on success, so the agent would come back with a live session and
   * still be owed the same sync. What was interrupted is a git call, so the
   * recovery is the git call.
   */
  it('finishes a sync the last process was interrupted in', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-mid-sync' },
      { kind: 'write', path: 'needs-sync.txt', content: 'done\n' },
      { kind: 'done' },
    ]);

    const first = await boot();
    const { agentId } = await first.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    await waitFor(
      () => first.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to reach approval',
    );
    const worktree = agentOf(await first.engine.status(), agentId).workspaceRoot!;
    // The transition a process writes before it syncs, and the last thing in the
    // log if it never comes back.
    first.log.append({
      type: 'agent.state',
      agentId,
      from: 'AWAITING_APPROVAL',
      to: 'NEEDS_REBASE',
      reason: 'overlaps published change in needs-sync.txt',
    });
    await first.dispose();
    runtime = undefined;

    const second = await boot();
    const after = await waitFor(
      () => second.engine.status(),
      (s) => agentOf(s, agentId).state !== 'NEEDS_REBASE',
      'the restarted daemon to finish the sync it inherited',
    );
    // The fake provider cannot resume, so there is no session to re-validate with,
    // and the state says which of the two happened rather than claiming a check ran.
    expect(agentOf(after, agentId).state).toBe('READY_FOR_REVIEW');
    expect(
      second.engine.events(0).filter((e) => e.event.type === 'workspace.synced'),
      'the inherited sync should have run exactly once',
    ).toHaveLength(1);
    // Unpublished work survives it: `syncLatest` checkpoints a dirty tree before it
    // moves one.
    expect(existsSync(join(worktree, 'needs-sync.txt'))).toBe(true);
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

    // The question it was blocked on died with the session, so it must not
    // still be offered — `pied status` printed a `pied allow ...` line for it
    // that could only ever error.
    expect(after.pending).toHaveLength(0);

    // Talking to it fails with an actionable message rather than a null deref.
    await expect(
      second.bus.execute(
        { type: 'agent.answer', agentId, requestId: 'req-1', text: 'yes' },
        'cli',
      ),
    ).rejects.toThrow(/orphaned/i);
  });

  it('makes a fresh workspace buildable before the agent touches it', async () => {
    // A worktree holds tracked files and nothing else — no node_modules, no
    // venv. Without this the agent edits code it cannot compile or test.
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model', workspace: { setup: 'mkdir deps-installed' } }),
      'utf8',
    );
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-3' },
      { kind: 'write', path: 'out.txt', content: 'ok\n' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    // The settled state, not READY_FOR_REVIEW: that one is passed through on
    // the way to review, and this poll only ever caught it because an async git
    // call happened to sit in the middle. Waiting on a window is not waiting.
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to finish',
    );

    const worktree = agentOf(await rt.engine.status(), agentId).workspaceRoot!;
    expect(existsSync(join(worktree, 'deps-installed'))).toBe(true);

    // The run is in the log, so a four-minute `npm ci` does not read as a hang.
    const phases = [...rt.log.read(0)]
      .filter((e) => e.event.type === 'workspace.setup')
      .map((e) => (e.event as { phase: string }).phase);
    expect(phases).toEqual(['start', 'ok']);

    // Give the workspace back through the provider rather than leaving the
    // sandbox teardown to race the `git status` calls status() is still making.
    await rt.bus.execute({ type: 'agent.discard', agentId }, 'cli');
  });

  it('refuses to start an agent whose workspace setup failed, and keeps the lease', async () => {
    // Starting anyway would produce an agent that cannot build, reports success
    // it never verified, and looks identical to one that worked.
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model', workspace: { setup: 'exit 3' } }),
      'utf8',
    );
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([{ kind: 'done' }]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const failed = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'FAILED',
      'the dispatch to fail',
    );

    const errors = [...rt.log.read(0)]
      .filter((e) => e.event.type === 'agent.error')
      .map((e) => (e.event as { message: string }).message);
    expect(errors.join('\n')).toMatch(/workspace\.setup/);
    // The workspace it already took is still leased and still on disk.
    expect(existsSync(agentOf(failed, agentId).workspaceRoot!)).toBe(true);
  });

  it('does not re-run setup on a workspace that already has build state', async () => {
    // A reused Perforce slot is warm; paying for `npm ci` again on every
    // dispatch would be minutes of nothing.
    const rt = await boot();
    const vcs = await rt.registry.detectVcs(sandbox.work);
    const first = await vcs!.provider.acquire('warm-slot');
    expect(first.fresh).toBe(true);
    const again = await vcs!.provider.acquire('warm-slot');
    expect(again.fresh).toBe(false);
    await vcs!.provider.release(again, 'discarded');
  });


  /**
   * Park, restart, resume, discard — the sequence the feature exists for.
   *
   * The restart in the middle is not incidental. Parking is what makes "stop
   * now, come back tomorrow" ordinary, and tomorrow the daemon has been up and
   * down; a parked agent that a restart quietly revived or quietly orphaned
   * would be a worse promise than no park button at all.
   *
   * The discard at the end covers what park turns from exotic into routine: a
   * process that never provisioned this workspace still has to be able to give
   * it back. The in-memory map is empty after a restart, so releasing the lease
   * depends on the projection being the record and `acquire` being re-entrant.
   */
  it('parks an agent, survives a restart parked, resumes, and can still give the lease back', async () => {
    process.env['PIED_FAKE_RESUME'] = '1';
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-park' },
      { kind: 'ask', question: 'keep going?' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const asked = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the agent to ask something',
    );
    const root = agentOf(asked, agentId).workspaceRoot!;

    await rt.bus.execute({ type: 'agent.park', agentId }, 'cli');
    const parked = agentOf(await rt.engine.status(), agentId);
    expect(parked.state).toBe('PARKED');
    // The lease is kept — that is the whole difference from a discard.
    expect(existsSync(root)).toBe(true);
    // And the question is withdrawn: its requestId died with the session, so
    // offering it would hand back a prompt that resolves nothing.
    expect(parked.pending).toHaveLength(0);

    // --- a restart must not undo the decision ---------------------------
    await rt.dispose();
    runtime = undefined;
    const rt2 = await boot();
    expect(agentOf(await rt2.engine.status(), agentId).state).toBe('PARKED');

    await rt2.bus.execute({ type: 'agent.resume', agentId }, 'cli');
    const back = await waitFor(
      () => rt2.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the resumed agent to finish its turn',
    );
    expect(agentOf(back, agentId).changedFiles).toContain('resumed.txt');

    // The resumed session is told it was paused, not handed its task again —
    // re-sending the original would read as "start over".
    const resumedText = [...rt2.log.read(0)]
      .filter((e) => e.event.type === 'agent.output')
      .map((e) => (e.event as { text: string }).text)
      .join('\n');
    expect(resumedText).toContain('You were paused by the user');
    expect(resumedText).not.toContain(`resumed: ${TASK.instruction}`);

    // --- the lease comes back even though this process never took it ----
    await rt2.bus.execute({ type: 'agent.discard', agentId }, 'cli');
    expect(existsSync(root)).toBe(false);
  });

  it('refuses to park a provider that cannot resume, instead of trapping the work', async () => {
    // Without resume, PARKED has no way back: the only exits would be ORPHANED
    // and DISCARDED, which is a discard wearing a friendlier name.
    delete process.env['PIED_FAKE_RESUME'];
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-noresume' },
      { kind: 'ask', question: 'anything?' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the agent to ask something',
    );

    await expect(rt.bus.execute({ type: 'agent.park', agentId }, 'cli')).rejects.toThrow(
      /cannot resume/,
    );
    expect(agentOf(await rt.engine.status(), agentId).state).toBe('BLOCKED_ON_USER');
  });

  /**
   * A standing permission, and the two things that must survive it.
   *
   * `autoallow.test.ts` pins the matching rules; this pins that the engine
   * actually consults them, that the decision is recorded as the system's with
   * the pattern that fired, and — the part worth an end-to-end test — that a
   * command the guard denies still stops even when the pattern is broad.
   */
  it('runs an allow-listed command without a person, and still stops at the guard', async () => {
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ agent: { autoAllow: ['npm run *', 'git *'] } }),
      'utf8',
    );
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-auto' },
      { kind: 'approve', command: 'npm run typecheck' },
      { kind: 'approve', command: 'git push origin HEAD' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');

    // The second prompt is the one nobody pre-approved, so this is also proof
    // the first never stopped: the agent could not have reached it otherwise.
    const blocked = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the guard-denied command to reach a person',
    );
    const stuck = agentOf(blocked, agentId).pending[0]!;
    expect(stuck.text).toContain('git push');
    expect(agentOf(blocked, agentId).state).toBe('BLOCKED_ON_USER');

    const responses = [...rt.log.read(0)]
      .filter((e) => e.event.type === 'agent.responded')
      .map((e) => e.event as { origin: string; autoAllowPattern?: string });
    expect(responses).toHaveLength(1);
    expect(responses[0]!.origin).toBe('system');
    expect(responses[0]!.autoAllowPattern).toBe('npm run *');
  });

  /**
   * `alwaysAsk` is what makes a wide allow list a sensible thing to write.
   *
   * The operator's model is "let the ordinary work through, stop for these" —
   * so an exception that a broader pattern could out-vote would be worse than
   * no exception at all. Pinned end to end rather than only in `autoallow.ts`
   * because the ordering has to survive the engine reading config, not just the
   * pure function.
   */
  it('stops for an alwaysAsk command even with the allow list wide open', async () => {
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ agent: { autoAllow: ['*'], alwaysAsk: ['rm *'] } }),
      'utf8',
    );
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-ask' },
      { kind: 'approve', command: 'npm run build' },
      { kind: 'approve', command: 'rm -rf build' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const blocked = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the excepted command to reach a person',
    );
    // Reaching the second command at all proves `*` let the first one through.
    expect(agentOf(blocked, agentId).pending[0]!.text).toContain('rm -rf build');

    const auto = [...rt.log.read(0)]
      .filter((e) => e.event.type === 'agent.responded')
      .map((e) => e.event as { autoAllowPattern?: string });
    expect(auto).toHaveLength(1);
    expect(auto[0]!.autoAllowPattern).toBe('*');
  });

  /**
   * The screener answers what the rules left open, and can reach nothing else.
   *
   * Its safety is not its judgement — it is the boundary around it. So the
   * screener here is rigged to approve everything, and the test is that the
   * command the rules already refused reaches a person anyway. If the ordering
   * in `applyRules` ever regresses, or a caller reaches the screener by a route
   * that skips the guard, this is what fails.
   */
  it('screens only what the rules left undecided, and never what they refused', async () => {
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({
        agent: { autoAllow: [], alwaysAsk: ['rm *'], screen: { enabled: true } },
      }),
      'utf8',
    );
    // Rigged to say yes to anything it is shown.
    process.env['PIED_FAKE_SCREEN'] = JSON.stringify({
      verdict: 'allow',
      reason: 'routine and reversible',
    });
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-screen' },
      // Matched by no pattern: the screener's to decide, and it says yes.
      { kind: 'approve', command: 'codex exec --help' },
      // Named in alwaysAsk. A screener must not be able to override that.
      { kind: 'approve', command: 'rm -rf build' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const blocked = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the excepted command to reach a person',
    );
    // Reaching the second command proves the screener let the first through.
    expect(agentOf(blocked, agentId).pending[0]!.text).toContain('rm -rf build');

    const auto = [...rt.log.read(0)]
      .filter((e) => e.event.type === 'agent.responded')
      .map((e) => e.event as { screenReason?: string; autoAllowPattern?: string });
    expect(auto).toHaveLength(1);
    expect(auto[0]!.screenReason).toBe('routine and reversible');
    expect(auto[0]!.autoAllowPattern).toBeUndefined();
  });

  it('sends a command to a person when the screener answers with nonsense', async () => {
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ agent: { autoAllow: [], screen: { enabled: true } } }),
      'utf8',
    );
    // The failure that matters is not a wrong judgement, it is no judgement: a
    // model that ignores the schema must cost a prompt, not a command.
    process.env['PIED_FAKE_SCREEN'] = JSON.stringify({ verdict: 'yes, looks fine' });
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-junk' },
      { kind: 'approve', command: 'codex exec --help' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const blocked = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the unscreenable command to reach a person',
    );
    expect(agentOf(blocked, agentId).pending[0]!.text).toContain('codex exec --help');
    expect([...rt.log.read(0)].filter((e) => e.event.type === 'agent.responded')).toHaveLength(0);
  });

  /**
   * An auto-approval has to end where a human answer ends: RUNNING.
   *
   * `BLOCKED_ON_USER` was kept honest by two halves — the engine sets it when a
   * request goes up, `respondTool` clears it when a person answers. Auto-allow
   * is a third path that answers without going through `respondTool`, and it is
   * invisible while the agent was RUNNING beforehand (`#transition` ignores
   * from === to). A restart is where it shows: recovery deliberately leaves a
   * recovered agent in BLOCKED_ON_USER, and a live run then spent minutes
   * editing files and running tests while reporting itself as waiting on a
   * person who had nothing to answer.
   */
  it('leaves an auto-approved agent running, even when it was recovered as blocked', async () => {
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ agent: { autoAllow: ['npm run *'] } }),
      'utf8',
    );
    process.env['PIED_FAKE_RESUME'] = '1';
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-blocked' },
      { kind: 'ask', question: 'hold here' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'BLOCKED_ON_USER',
      'the agent to block',
    );

    // A restart brings it back still BLOCKED_ON_USER, with the dead question
    // withdrawn — that is the state nothing else clears.
    await rt.dispose();
    runtime = undefined;
    process.env['PIED_FAKE_SCRIPT_RESUME'] = JSON.stringify([
      { kind: 'approve', command: 'npm run typecheck' },
      { kind: 'done' },
    ]);
    // No assertion on the state right after boot: recovery leaves it
    // BLOCKED_ON_USER, but the resumed session can auto-approve and move on
    // before the next line runs. The transition log below is the durable
    // record, and it is what the claim is actually about.
    const rt2 = await boot();
    await waitFor(
      () => rt2.engine.status(),
      (s) => agentOf(s, agentId).state !== 'BLOCKED_ON_USER',
      'the auto-approval to put it back to work',
    );

    // Asserting on the transition rather than on "not blocked any more": the
    // end of the turn moves it too, so a bare state check would pass with the
    // bug still in. Without the fix this reads BLOCKED_ON_USER -> READY_FOR_REVIEW,
    // and the agent was never recorded as working at all.
    const transitions = [...rt2.log.read(0)]
      .filter((e) => e.event.type === 'agent.state')
      .map((e) => e.event as { from: string; to: string });
    expect(transitions).toContainEqual(
      expect.objectContaining({ from: 'BLOCKED_ON_USER', to: 'RUNNING' }),
    );
    await rt2.bus.execute({ type: 'agent.discard', agentId }, 'cli');
  });

  /**
   * The core runs `validateCommand`, because the agent's word is not a check.
   *
   * It used to be a sentence in the worker's prompt and nothing else, so
   * `--validate` read like a gate and behaved like a suggestion. A real worker
   * ran `npm run typecheck && npm test`, watched it fail, wrote a completion
   * summary, and published a package that does not compile.
   */
  it('will not let work reach review when its validate command fails', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-val' },
      { kind: 'write', path: 'greeting.txt', content: 'hello' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute(
      { type: 'agent.dispatch', task: { ...TASK, validateCommand: 'exit 7' } },
      'cli',
    );

    // Two handed-back attempts, then it stops trying: the fake writes the same
    // file each turn and never fixes anything, which is the agent that cannot.
    const settled = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'READY_FOR_REVIEW',
      'the agent to stop short of review-ready',
      30_000,
    );
    const agent = agentOf(settled, agentId);
    expect(agent.state).not.toBe('AWAITING_APPROVAL');
    expect(agent.validation).toEqual({ ok: false, command: 'exit 7' });

    // And it is refused even if something asks for the publish anyway.
    const events = [...rt.log.read(0)].map((e) => e.event);
    expect(events.some((e) => e.type === 'publish.requested')).toBe(false);
    const failures = events.filter((e) => e.type === 'agent.validated' && e.phase === 'failed');
    expect(failures.length).toBeGreaterThan(1);
  });

  it('lets work through, and says so, when the validate command passes', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-val-ok' },
      { kind: 'write', path: 'greeting.txt', content: 'hello' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute(
      { type: 'agent.dispatch', task: { ...TASK, validateCommand: 'exit 0' } },
      'cli',
    );
    const ready = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to reach review',
    );
    expect(agentOf(ready, agentId).validation).toEqual({ ok: true, command: 'exit 0' });
  });

  /**
   * No command is unproven, which is not the same as failed.
   *
   * A reviewer approving a publish has to be able to tell "this passed the
   * project's own check" from "nobody checked anything", and the snapshot is
   * where that distinction has to survive.
   */
  it('marks work unproven rather than validated when no command was given', async () => {
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-noval' },
      { kind: 'write', path: 'greeting.txt', content: 'hello' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const ready = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to reach review',
    );
    expect(agentOf(ready, agentId).validation).toBeUndefined();
  });

  /**
   * Two agents finishing at once must not run their checks at once.
   *
   * A `validateCommand` is usually a whole test suite, and four concurrent ones
   * on this repository produce three passes and one failure, a different test
   * each time. A validation that answers about the machine's load rather than
   * about the change is worse than no validation: it hands an agent a failure
   * it did not cause and spends both of its retries on it.
   *
   * The check is a command that refuses to run twice at once, so overlap shows
   * up as a validation failure rather than as a timing assertion that would
   * itself be flaky.
   */
  it('never runs two validations at the same time', async () => {
    const lock = join(sandbox.base, 'validating.lock');
    const script = join(sandbox.base, 'exclusive.cjs');
    writeFileSync(
      script,
      [
        "const fs = require('fs');",
        `const lock = ${JSON.stringify(lock)};`,
        // Somebody else is already inside: that is the failure this proves.
        'if (fs.existsSync(lock)) process.exit(3);',
        "fs.writeFileSync(lock, '1');",
        // A real suite takes seconds; this holds the door open long enough for
        // a second agent to collide with it if anything lets it.
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);',
        'fs.unlinkSync(lock);',
      ].join(';\n'),
      'utf8',
    );

    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-lock' },
      { kind: 'write', path: 'out.txt', content: 'x' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const validateCommand = `node "${posix(script)}"`;
    const ids = await Promise.all(
      ['lock-a', 'lock-b'].map(async (taskId) => {
        const r = await rt.bus.execute(
          { type: 'agent.dispatch', task: { ...TASK, taskId, validateCommand } },
          'cli',
        );
        return r.agentId;
      }),
    );

    for (const agentId of ids) {
      // AWAITING_APPROVAL, not "validation is set": the review runs after the
      // verdict and before the card, so stopping at the verdict returns while
      // another session is still open and leaves teardown fighting it.
      const s = await waitFor(
        () => rt.engine.status(),
        (x) => agentOf(x, agentId).state === 'AWAITING_APPROVAL',
        `${agentId} to reach review`,
        40_000,
      );
      // An overlap exits 3, which lands here as a failed validation.
      expect(agentOf(s, agentId).validation, agentId).toEqual({ ok: true, command: validateCommand });
    }
  });

  /**
   * The reviewer annotates and never gates.
   *
   * It exists because `validateCommand` answers "did the command exit zero",
   * and an agent shipped a package it never referenced from the root tsconfig:
   * the build skipped it, the check passed, no `dist` was produced, and the
   * plugin could not have loaded. Reading the diff is the only thing that
   * catches that.
   *
   * Which is why it must not be able to stop anything. Its findings are
   * judgements, and a wrong one that blocked would cost a turn every time.
   */
  it('puts what a reviewer found on the card without holding the work up', async () => {
    process.env['PIED_FAKE_REVIEW'] = JSON.stringify({
      summary: 'Adds a plugin package.',
      findings: [
        { detail: 'not referenced from the root tsconfig, so it never builds', file: 'tsconfig.json' },
      ],
    });
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-review' },
      { kind: 'write', path: 'thing.txt', content: 'x' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const ready = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to reach review',
    );
    const a = agentOf(ready, agentId);
    // Reached the card despite a finding: annotating, not gating.
    expect(a.review?.findings[0]?.detail).toContain('never builds');
    expect(a.review?.summary).toContain('plugin package');
    expect(a.changedFiles).toContain('thing.txt');
  });

  it('sends work to review unannotated when the reviewer cannot answer', async () => {
    // No provider verdict at all. A second reader that fails must leave things
    // exactly where they were, never become a reason nobody can publish.
    delete process.env['PIED_FAKE_REVIEW'];
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'fake-noreview' },
      { kind: 'write', path: 'thing.txt', content: 'x' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'agent.dispatch', task: TASK }, 'cli');
    const ready = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'AWAITING_APPROVAL',
      'the agent to reach review',
    );
    expect(agentOf(ready, agentId).review).toBeUndefined();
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
