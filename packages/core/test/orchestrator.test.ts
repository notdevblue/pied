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
    JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model' }, null, 2),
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
  const saved = {
    home: process.env['PIED_HOME'],
    w: process.env['PIED_FAKE_SCRIPT'],
    o: process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'],
    s: process.env['PIED_FAKE_SCRIPT_SEND'],
    n: process.env['PIED_FAKE_NO_CONVERSE'],
    r: process.env['PIED_FAKE_RESUME'],
  };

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
      ['PIED_FAKE_SCRIPT_SEND', saved.s],
      ['PIED_FAKE_NO_CONVERSE', saved.n],
      ['PIED_FAKE_RESUME', saved.r],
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
        kind: 'call',
        name: 'propose_plan',
        input: {
          note: 'two unrelated files, so two agents',
          tasks: [
            { title: 'fix alpha', instruction: 'edit alpha.txt', expectedFiles: ['alpha.txt'] },
            { title: 'fix beta', instruction: 'edit beta.txt', expectedFiles: ['beta.txt'] },
          ],
        },
      },
      { kind: 'text', text: 'split it by file' },
      { kind: 'done' },
    ]);
    process.env['PIED_FAKE_SCRIPT'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'w' },
      { kind: 'write', path: 'out.txt', content: 'done\n' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute(
      { type: 'plan.request', request: 'fix alpha and beta' },
      'cli',
    );

    const planned = await waitFor(
      () => rt.engine.status(),
      (s) => s.plans.some((p) => p.status === 'proposed'),
      'the orchestrator to propose a plan',
    );

    const orch = agentOf(planned, agentId);
    expect(orch.kind).toBe('orchestrator');
    expect(orch.workspaceRoot).toBeUndefined();
    // Proposing is something it did, not the end of it: the conversation is still
    // there to be corrected. COMPLETED here would mean the only way to say "no,
    // split it the other way" is to start again from nothing.
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'IDLE',
      'the orchestrator to go idle with its session intact',
    );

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

  /**
   * The weaker provider's route, which is the one `codex` takes.
   *
   * `customTools` and `steer` are what the engine reads as "can hold a
   * conversation"; without them the plan has to come back as the shape of the
   * final message, and a malformed one has nowhere to go but FAILED — there is no
   * session left that could be told to try again.
   */
  it('fails loudly when a schema-only provider returns a malformed plan', async () => {
    process.env['PIED_FAKE_NO_CONVERSE'] = '1';
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-2' },
      { kind: 'done', structuredOutput: { tasks: [{ title: 'no instruction here' }] } },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute(
      { type: 'plan.request', request: 'do something' },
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

  it('still proposes and stops on a schema-only provider', async () => {
    // The path that existed before conversations did, unchanged. A provider that
    // cannot converse must not lose the orchestrator — it just gets the version
    // that answers once.
    process.env['PIED_FAKE_NO_CONVERSE'] = '1';
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-schema' },
      { kind: 'done', structuredOutput: { tasks: [{ title: 't', instruction: 'do t' }] } },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'plan.request', request: 'do it' }, 'cli');
    const done = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'COMPLETED',
      'the one-shot orchestrator to finish',
    );
    expect(done.plans.filter((p) => p.status === 'proposed')).toHaveLength(1);
  });

  /**
   * A bad plan from a session that can be told about it.
   *
   * The refusal is the same — nothing is partially accepted — but the consequence
   * is not: the tool answers with the error and the conversation carries on, which
   * is the one thing the schema route cannot do.
   */
  it('hands a malformed plan back to a conversation instead of killing it', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-bad' },
      { kind: 'call', name: 'propose_plan', input: { tasks: [{ title: 'no instruction' }] } },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'plan.request', request: 'do it' }, 'cli');
    const after = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'IDLE',
      'the conversation to survive a rejected plan',
    );
    expect(after.plans).toHaveLength(0);

    const toolResult = rt.engine
      .events(0)
      .map((e) => e.event)
      .find((e) => e.type === 'agent.tool' && e.name === 'propose_plan' && e.status === 'ok');
    expect((toolResult as { result?: string } | undefined)?.result).toContain('instruction');
  });

  it('hands extension-contributed tools and MCP servers to the session', async () => {
    // Registering a contribution is not enough — it has to reach the model, or
    // the extension silently does nothing. The fixture extension registers
    // `fixture_tool` and an MCP server; the fake provider echoes what it got.
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-tools' },
      { kind: 'call', name: 'propose_plan', input: { tasks: [{ title: 't', instruction: 'i' }] } },
      { kind: 'done' },
    ]);
    const rt = await boot();
    await rt.bus.execute({ type: 'plan.request', request: 'plan it' }, 'cli');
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
    // An extension's tool does not displace the plan tool, and neither displaces
    // the other: the model has to be able to reach both in one session.
    expect((echoed as { text: string }).text).toContain('propose_plan');
  });

  it('runs read-only, so the orchestrator cannot touch the checkout', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-3' },
      { kind: 'call', name: 'propose_plan', input: { tasks: [{ title: 't', instruction: 'i' }] } },
      { kind: 'done' },
    ]);
    const rt = await boot();
    await rt.bus.execute({ type: 'plan.request', request: 'plan it' }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => s.plans.length > 0,
      'a proposal',
    );
    // The project directory is the orchestrator's cwd; nothing may have changed.
    expect(git(sandbox.work, ['status', '--porcelain'])).toBe('');
  });

  /**
   * The behaviour this whole path exists for.
   *
   * Every message used to open its own session, which meant the orchestrator
   * could not be corrected — only re-asked with more words, by something that had
   * never heard the first attempt.
   */
  it('continues one conversation instead of starting a session per message', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-talk' },
      { kind: 'text', text: 'this looks like one task, not three' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const first = await rt.bus.execute({ type: 'plan.request', request: 'clean up the auth code' }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, first.agentId).state === 'IDLE',
      'the first turn to end',
    );

    const second = await rt.bus.execute({ type: 'plan.request', request: 'no, split it by package' }, 'cli');
    expect(second.agentId, 'a follow-up must reach the same session').toBe(first.agentId);
    expect((await rt.engine.status()).agents.filter((a) => a.kind === 'orchestrator')).toHaveLength(1);

    // The session was actually told, not just recorded as told.
    await waitFor(
      () => rt.engine.status(),
      () =>
        rt.engine
          .events(0)
          .some(
            (e) =>
              e.event.type === 'agent.output' && e.event.text === 'received: no, split it by package',
          ),
      'the provider to receive the follow-up',
    );
    // And nothing is left owed.
    expect(agentOf(await rt.engine.status(), first.agentId).queued).toHaveLength(0);
  });

  /**
   * Typing while it is still answering.
   *
   * The provider would take the message now — that is what `steer` means — but a
   * sentence dropped into the middle of a turn is not what a person typing is
   * doing; they are saying the next thing. It is durable in between, so a crash
   * cannot swallow it, and it is visible while it waits, because a message that
   * will not be read for two minutes otherwise looks like one that was ignored.
   */
  it('queues a message sent mid-turn and hands it over when the turn ends', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-queue' },
      { kind: 'ask', question: 'which package?' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'plan.request', request: 'start' }, 'cli');
    const blocked = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the orchestrator to ask something',
    );
    const requestId = agentOf(blocked, agentId).pending[0]!.requestId;

    await rt.bus.execute({ type: 'plan.request', request: 'actually, wait' }, 'cli');
    const queued = agentOf(await rt.engine.status(), agentId).queued;
    expect(queued, 'a mid-turn message waits rather than interrupting').toHaveLength(1);
    expect(queued[0]?.text).toBe('actually, wait');
    // Not delivered yet, so nothing has been told to the provider.
    expect(
      rt.engine
        .events(0)
        .some((e) => e.event.type === 'agent.output' && e.event.text.startsWith('received:')),
    ).toBe(false);

    await rt.bus.execute({ type: 'agent.answer', agentId, requestId, text: 'the auth one' }, 'cli');

    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).queued.length === 0,
      'the queued message to be handed over at the turn boundary',
    );
    expect(
      rt.engine
        .events(0)
        .some(
          (e) => e.event.type === 'agent.output' && e.event.text === 'received: actually, wait',
        ),
    ).toBe(true);
  });

  it('starts a new conversation on request and closes the old one', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-fresh' },
      { kind: 'text', text: 'thinking about it' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const first = await rt.bus.execute({ type: 'plan.request', request: 'one' }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, first.agentId).state === 'IDLE',
      'the first conversation to settle',
    );

    const second = await rt.bus.execute(
      { type: 'plan.request', request: 'forget that, start over', fresh: true },
      'cli',
    );
    expect(second.agentId).not.toBe(first.agentId);
    // COMPLETED, not DISCARDED: nothing was thrown away and no lease was held.
    // Its transcript is where the user goes to read what was already decided.
    expect(agentOf(await rt.engine.status(), first.agentId).state).toBe('COMPLETED');
  });

  /**
   * A restart must not end the conversation.
   *
   * IDLE is where it waits, and leaving that state out of recovery would orphan it
   * on every restart — so the next thing the user typed would open a fresh session
   * with none of the conversation in it, which is the behaviour this replaced.
   */
  it('re-attaches an idle conversation across a daemon restart', async () => {
    process.env['PIED_FAKE_RESUME'] = '1';
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-restart' },
      { kind: 'text', text: 'had a look' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'plan.request', request: 'have a look' }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).state === 'IDLE',
      'the conversation to go idle',
    );

    await rt.dispose();
    runtime = undefined;
    const again = await boot();

    const recovered = await waitFor(
      () => again.engine.status(),
      (s) => agentOf(s, agentId).state !== 'ORPHANED',
      'the conversation to come back',
    );
    expect(agentOf(recovered, agentId).state).not.toBe('ORPHANED');

    // Still the same conversation, and still able to hear something new.
    const next = await again.bus.execute({ type: 'plan.request', request: 'still here?' }, 'cli');
    expect(next.agentId).toBe(agentId);
  });

  /**
   * No model configured is a refusal, not a default.
   *
   * Passing none does not mean "the sensible one" — it means the provider's SDK
   * picks, which on provider-claude is `claude-opus-4-5-20251101` no matter what
   * the user configured, and the log could not even name it afterwards. So the
   * engine will not start a session without one, and says which command fixes it.
   */
  it('refuses to start anything when no model is configured', async () => {
    writeFileSync(
      join(sandbox.work, 'pied.config.json'),
      JSON.stringify({ defaultProvider: 'fake' }, null, 2),
      'utf8',
    );
    const rt = await boot();

    await expect(rt.bus.execute({ type: 'plan.request', request: 'anything' }, 'cli')).rejects.toThrow(
      /no model is configured/,
    );
    // Refused before an agent exists, rather than agents that all fail.
    const err = await rt.bus
      .execute(
        {
          type: 'agent.dispatch',
          task: { taskId: 't', title: 't', instruction: 'do t', provider: 'fake' },
        },
        'cli',
      )
      .catch((e: unknown) => e as { message: string; hint?: string });
    expect(err.message).toMatch(/no model is configured/);
    expect(err.hint).toMatch(/pied config set --machine defaultModel/);
    expect((await rt.engine.status()).agents).toHaveLength(0);

    // And `doctor` says the same thing without a daemon, for a headless setup.
    const report = await rt.bus.execute({ type: 'doctor.run' }, 'cli');
    const check = report.checks.find((c) => c.id === 'config.defaultModel');
    expect(check?.status).toBe('fail');
    expect(check?.fix?.command).toMatch(/^pied config set --machine defaultModel /);
    expect(check?.fix?.automatable).toBe(false);
  });

  /** What ran, not what was asked for — the only place that answer exists. */
  it('records the model the provider actually resolved', async () => {
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-model', model: 'fake-model-resolved' },
      { kind: 'done' },
    ]);
    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'plan.request', request: 'go' }, 'cli');

    const seen = await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).model !== undefined,
      'the resolved model to reach the snapshot',
    );
    expect(agentOf(seen, agentId).model).toBe('fake-model-resolved');
    expect(
      rt.engine
        .events(0)
        .some((e) => e.event.type === 'agent.session' && e.event.model === 'fake-model-resolved'),
    ).toBe(true);
  });

  /**
   * A message the daemon died holding.
   *
   * It is durable so that this case is recoverable, which only means anything if
   * something actually recovers it. Recovery used to re-attach the session and
   * stop there, so the message stayed in the projection for good — visible,
   * never handed over, with a comment claiming a re-attach would deliver it.
   */
  it('delivers a message the restart was still holding', async () => {
    process.env['PIED_FAKE_RESUME'] = '1';
    process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] = JSON.stringify([
      { kind: 'session', providerSessionId: 'orch-owed' },
      { kind: 'ask', question: 'which package?' },
      { kind: 'done' },
    ]);

    const rt = await boot();
    const { agentId } = await rt.bus.execute({ type: 'plan.request', request: 'start' }, 'cli');
    await waitFor(
      () => rt.engine.status(),
      (s) => agentOf(s, agentId).pending.length > 0,
      'the orchestrator to ask something',
    );
    // Queued behind a turn that never finishes, because the daemon goes away.
    await rt.bus.execute({ type: 'plan.request', request: 'the auth one' }, 'cli');
    expect(agentOf(await rt.engine.status(), agentId).queued).toHaveLength(1);

    await rt.dispose();
    runtime = undefined;
    const again = await boot();

    await waitFor(
      () => again.engine.status(),
      (s) => agentOf(s, agentId).queued.length === 0,
      'the owed message to be handed over after recovery',
    );
    expect(
      again.engine
        .events(0)
        .some((e) => e.event.type === 'agent.output' && e.event.text === 'received: the auth one'),
    ).toBe(true);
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
