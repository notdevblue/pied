import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type Runtime } from '../src/runtime.js';
import { bundledPluginsDir } from '../src/paths.js';
import { parsePlan, PLAN_SCHEMA } from '../src/orchestrator/plan-schema.js';
import type { StatusSnapshot } from '@pied/shared';

/**
 * Orchestrator (Phase 2.1) and the conflict/rebase path (Phase 2.3).
 *
 * Both are here because the second only becomes reachable through the first:
 * a single dispatched agent can never go stale, so the rebase machinery is only
 * exercised once a plan fans out into agents that overlap.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plugins');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}
const posix = (p: string): string => p.replace(/\\/g, '/');

interface Sandbox {
  base: string;
  work: string;
  origin: string;
  logPath: string;
}

function makeSandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), 'pied-orch-'));
  const origin = join(base, 'origin.git');
  const work = join(base, 'work');
  execFileSync('git', ['init', '--bare', origin], { windowsHide: true });
  execFileSync('git', ['init', work], { windowsHide: true });
  git(work, ['config', 'user.email', 'pied@test.local']);
  git(work, ['config', 'user.name', 'Pied Test']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(work, 'shared.txt'), 'line one\n', 'utf8');
  // Pin the provider. Without this the orchestrator falls back to whichever
  // provider loaded first, which here is the real `claude` plugin — the test
  // would then spawn an actual model session in a temp directory. Committed so
  // the read-only assertion can compare against a genuinely clean tree.
  writeFileSync(
    join(work, 'pied.config.json'),
    JSON.stringify({ defaultProvider: 'fake' }, null, 2),
    'utf8',
  );
  git(work, ['add', '-A']);
  git(work, ['commit', '-m', 'initial']);
  git(work, ['remote', 'add', 'origin', posix(origin)]);
  git(work, ['push', '-u', 'origin', git(work, ['rev-parse', '--abbrev-ref', 'HEAD'])]);
  return { base, work, origin, logPath: join(base, 'events.sqlite') };
}

/**
 * Windows keeps handles on the sqlite WAL and on git's pack files a little
 * longer than the process that opened them, so a first delete can hit EPERM.
 * Retry briefly; a temp directory that outlives the run is the OS's problem,
 * and failing the suite over it would hide the assertion that actually matters.
 */
function removeSandbox(base: string): void {
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(base, { recursive: true, force: true });
      return;
    } catch {
      execFileSync(process.execPath, ['-e', 'setTimeout(()=>{},150)'], { windowsHide: true });
    }
  }
}

async function waitFor<T>(
  read: () => Promise<T>,
  ok: (v: T) => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (Date.now() < deadline) {
    last = await read();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}; last = ${JSON.stringify(last)}`);
}

const agentOf = (s: StatusSnapshot, id: string) => {
  const a = s.agents.find((x) => x.agentId === id);
  if (!a) throw new Error(`no agent ${id}`);
  return a;
};

describe('plan parsing', () => {
  it('describes the schema it enforces', () => {
    // The prompt and the parser have to agree; if the schema drops a field the
    // prompt still asks for, the model's answer silently loses it.
    const props = (PLAN_SCHEMA['properties'] as Record<string, unknown>)['tasks'] as Record<
      string,
      unknown
    >;
    const item = (props['items'] as Record<string, unknown>)['properties'] as Record<string, unknown>;
    expect(Object.keys(item).sort()).toEqual([
      'expectedFiles',
      'instruction',
      'title',
      'validateCommand',
    ]);
  });

  it('rejects a malformed plan instead of dropping tasks', () => {
    // Silently skipping a bad task would tell the user five agents are coming
    // when four are.
    expect(() => parsePlan(undefined)).toThrow(/no structured plan/);
    expect(() => parsePlan({ tasks: [] })).toThrow(/no tasks/);
    expect(() => parsePlan({ tasks: [{ title: 'a' }] })).toThrow(/no instruction/);
    expect(() => parsePlan({ tasks: [{ instruction: 'a' }] })).toThrow(/no title/);
  });

  it('keeps optional fields only when present', () => {
    const plan = parsePlan({
      tasks: [
        { title: 'a', instruction: 'do a' },
        { title: 'b', instruction: 'do b', expectedFiles: ['x.ts'], validateCommand: 'npm test' },
      ],
      note: 'split by file',
    });
    expect(plan.tasks[0]).toEqual({ title: 'a', instruction: 'do a' });
    expect(plan.tasks[1]?.expectedFiles).toEqual(['x.ts']);
    expect(plan.note).toBe('split by file');
  });
});

describe('orchestrator', () => {
  let sandbox: Sandbox;
  let runtime: Runtime | undefined;
  const saved = { home: process.env['PIED_HOME'], w: process.env['PIED_FAKE_SCRIPT'], o: process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] };

  beforeEach(() => {
    sandbox = makeSandbox();
    process.env['PIED_HOME'] = join(sandbox.base, 'home');
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    for (const [k, v] of [
      ['PIED_HOME', saved.home],
      ['PIED_FAKE_SCRIPT', saved.w],
      ['PIED_FAKE_SCRIPT_ORCHESTRATOR', saved.o],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeSandbox(sandbox.base);
  });

  async function boot(): Promise<Runtime> {
    runtime = await createRuntime({
      projectDir: sandbox.work,
      eventLogPath: sandbox.logPath,
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });
    return runtime;
  }

  it('turns a request into a proposal and dispatches only after a human approves', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-1' },
      {
        kind: 'done',
        structuredOutput: {
          note: 'two unrelated files, so two agents',
          tasks: [
            { title: 'fix alpha', instruction: 'edit alpha.txt', expectedFiles: ['alpha.txt'] },
            { title: 'fix beta', instruction: 'edit beta.txt', expectedFiles: ['beta.txt'] },
          ],
        },
      },
    ]);
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'w' },
      { kind: 'write', path: 'out.txt', content: 'done\n' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute(
      { type: 'orchestrator.ask', request: 'fix alpha and beta' },
      'cli',
    );

    const planned = await waitFor(
      () => rt.engine.status(),
      (s) => s.plans.some((p) => p.status === 'proposed'),
      'the orchestrator to propose a plan',
    );

    const orch = agentOf(planned, agentId);
    expect(orch.kind).toBe('orchestrator');
    // It planned and stopped; it has nothing to publish and no workspace.
    expect(orch.state).toBe('COMPLETED');
    expect(orch.workspaceRoot).toBeUndefined();

    const plan = planned.plans.find((p) => p.status === 'proposed')!;
    expect(plan.origin).toBe('orchestrator');
    expect(plan.tasks).toHaveLength(2);
    expect(plan.note).toContain('two agents');

    // Nothing has been dispatched yet — proposing is not starting.
    expect(planned.agents.filter((a) => a.kind === 'worker')).toHaveLength(0);

    // ...and MCP cannot be the one to start it.
    await expect(
      rt.bus.execute({ type: 'plan.approve', planId: plan.planId }, 'mcp'),
    ).rejects.toThrow(/not available to the mcp surface/);
    expect((await rt.engine.status()).agents.filter((a) => a.kind === 'worker')).toHaveLength(0);

    const { agentIds } = await rt.bus.execute(
      { type: 'plan.approve', planId: plan.planId },
      'cli',
    );
    expect(agentIds).toHaveLength(2);

    await waitFor(
      () => rt.engine.status(),
      (s) => s.agents.filter((a) => a.kind === 'worker').length === 2,
      'both workers to exist',
    );
  });

  it('fails loudly when the plan comes back malformed', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-2' },
      { kind: 'done', structuredOutput: { tasks: [{ title: 'no instruction here' }] } },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute(
      { type: 'orchestrator.ask', request: 'do something' },
      'cli',
    );

    const failed = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'FAILED',
      'the orchestrator to fail on a bad plan',
    );
    expect(failed.plans).toHaveLength(0);
    const errors = rt.engine.events(0).filter((e) => e.event.type === 'agent.error');
    expect(errors.at(-1)?.event).toMatchObject({ message: expect.stringContaining('instruction') });
  });

  it('hands extension-contributed tools and MCP servers to the session', async () => {
    // Registering a contribution is not enough — it has to reach the model, or
    // the extension silently does nothing. The fixture extension registers
    // `fixture_tool` and an MCP server; the fake provider echoes what it got.
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-tools' },
      { kind: 'done', structuredOutput: { tasks: [{ title: 't', instruction: 'i' }] } },
    ]);
    const rt = await boot();
    await rt.bus.execute({ type: 'orchestrator.ask', request: 'plan it' }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => s.plans.length > 0,
      'a proposal',
    );

    const echoed = rt.engine
      .events(0)
      .map((e) => e.event)
      .find((e) => e.type === 'agent.output' && e.text.startsWith('spec.tools='));
    expect(echoed, 'the fake provider should have reported its spec').toBeDefined();
    expect((echoed as { text: string }).text).toContain('fixture_tool');
    expect((echoed as { text: string }).text).toContain('fixture-mcp');
  });

  it('runs read-only, so the orchestrator cannot touch the checkout', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-3' },
      { kind: 'done', structuredOutput: { tasks: [{ title: 't', instruction: 'i' }] } },
    ]);
    const rt = await boot();
    await rt.bus.execute({ type: 'orchestrator.ask', request: 'plan it' }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => s.plans.length > 0,
      'a proposal',
    );
    // The project directory is the orchestrator's cwd; nothing may have changed.
    expect(git(sandbox.work, ['status', '--porcelain'])).toBe('');
  });
});

describe('conflict and ordering', () => {
  let sandbox: Sandbox;
  let runtime: Runtime | undefined;
  const saved = { home: process.env['PIED_HOME'], w: process.env['PIED_FAKE_SCRIPT'] };

  beforeEach(() => {
    sandbox = makeSandbox();
    process.env['PIED_HOME'] = join(sandbox.base, 'home');
  });
  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    if (saved.home === undefined) delete process.env['PIED_HOME'];
    else process.env['PIED_HOME'] = saved.home;
    if (saved.w === undefined) delete process.env['PIED_FAKE_SCRIPT'];
    else process.env['PIED_FAKE_SCRIPT'] = saved.w;
    removeSandbox(sandbox.base);
  });

  it('rebases and re-validates the second agent after the first publishes', async () => {
    // Deciding a submit order is not enough: once the first change lands, the
    // second agent is working against a tree that no longer exists.
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'w' },
      { kind: 'write', path: 'shared.txt', content: 'line one\nedited\n' },
      { kind: 'done' },
    ]);

    runtime = await createRuntime({
      projectDir: sandbox.work,
      eventLogPath: sandbox.logPath,
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });
    const rt = runtime;

    const a = await rt.bus.execute(
      {
        type: 'agent.dispatch',
        task: { taskId: 'first', title: 'first', instruction: 'edit', provider: 'fake' },
      },
      'cli',
    );
    const b = await rt.bus.execute(
      {
        type: 'agent.dispatch',
        task: { taskId: 'second', title: 'second', instruction: 'edit', provider: 'fake' },
      },
      'cli',
    );

    await waitFor(
      () => rt.engine.status(),
      (s) =>
        agentOf(s, a.agentId).state === 'AWAITING_APPROVAL' &&
        agentOf(s, b.agentId).state === 'AWAITING_APPROVAL',
      'both agents to be ready',
    );

    // Both touched shared.txt.
    expect(agentOf(await rt.engine.status(), a.agentId).changedFiles).toContain('shared.txt');
    expect(agentOf(await rt.engine.status(), b.agentId).changedFiles).toContain('shared.txt');

    const published = await rt.bus.execute({ type: 'publish.approve', agentId: a.agentId }, 'cli');
    expect(published.ok, published.detail).toBe(true);

    // The second agent must not still be sitting in AWAITING_APPROVAL against a
    // stale tree — publishing it now would be meaningless.
    const after = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, b.agentId).state !== 'AWAITING_APPROVAL',
      'the second agent to be moved off its stale approval',
    );
    expect(['NEEDS_REBASE', 'REVALIDATING', 'BLOCKED_ON_USER', 'READY_FOR_REVIEW']).toContain(
      agentOf(after, b.agentId).state,
    );

    const transitions = rt.engine
      .events(0)
      .filter((e) => e.event.type === 'agent.state' && e.event.agentId === b.agentId)
      .map((e) => (e.event as { to: string }).to);
    expect(transitions).toContain('NEEDS_REBASE');
  });
});
