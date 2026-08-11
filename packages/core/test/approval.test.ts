import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type Runtime } from '../src/runtime.js';
import { bundledPluginsDir } from '../src/paths.js';

/**
 * The outbound-approval gate.
 *
 * Extensions do things that leave the machine — open a merge request, post to a
 * channel. Those get the same treatment as a publish: they wait for a person,
 * the decision is recorded, and an AI cannot be the one who says yes.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plugins');

describe('outbound approvals', () => {
  let base: string;
  let work: string;
  let runtime: Runtime | undefined;
  const savedHome = process.env['PIED_HOME'];

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pied-appr-'));
    work = join(base, 'work');
    execFileSync('git', ['init', work], { windowsHide: true });
    execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: work, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: work, windowsHide: true });
    writeFileSync(join(work, 'a.txt'), 'a\n', 'utf8');
    writeFileSync(
      join(work, 'pied.config.json'),
      JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model' }),
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: work, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: work, windowsHide: true });
    process.env['PIED_HOME'] = join(base, 'home');
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    if (savedHome === undefined) delete process.env['PIED_HOME'];
    else process.env['PIED_HOME'] = savedHome;
    try {
      rmSync(base, { recursive: true, force: true });
    } catch {
      // Windows may still hold the sqlite WAL; the OS cleans temp up later.
    }
  });

  async function boot(): Promise<Runtime> {
    runtime = await createRuntime({
      projectDir: work,
      eventLogPath: join(base, 'events.sqlite'),
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });
    return runtime;
  }

  it('parks a request until a person decides, and records who did', async () => {
    const rt = await boot();

    const decision = rt.engine.requestUserApproval(
      { title: 'Open a merge request?', detail: '3 files', outboundTo: 'gitlab.example.org' },
      'gitlab',
    );

    // It is visible and unanswered — the extension is blocked, not denied.
    const pending = (await rt.engine.status()).approvals;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.pluginId).toBe('gitlab');
    expect(pending[0]?.outboundTo).toBe('gitlab.example.org');

    const approvalId = pending[0]!.approvalId;

    // An AI cannot be the one to allow it.
    await expect(
      rt.bus.execute({ type: 'approval.resolve', approvalId, decision: 'approve' }, 'mcp'),
    ).rejects.toThrow(/not available to the mcp surface/);
    expect((await rt.engine.status()).approvals).toHaveLength(1);

    await rt.bus.execute({ type: 'approval.resolve', approvalId, decision: 'approve' }, 'cli');
    await expect(decision).resolves.toBe(true);

    expect((await rt.engine.status()).approvals).toHaveLength(0);
    const resolved = rt.engine
      .events(0)
      .filter((e) => e.event.type === 'approval.resolved')
      .map((e) => e.event);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ approved: true, origin: 'cli' });
  });

  it('resolves a denial as false', async () => {
    const rt = await boot();
    const decision = rt.engine.requestUserApproval({ title: 'Post to Slack?', detail: '' }, 'slack');
    const approvalId = (await rt.engine.status()).approvals[0]!.approvalId;
    await rt.bus.execute({ type: 'approval.resolve', approvalId, decision: 'deny' }, 'web');
    await expect(decision).resolves.toBe(false);
  });

  it('refuses to settle the same approval twice', async () => {
    const rt = await boot();
    void rt.engine.requestUserApproval({ title: 'once', detail: '' }, 'x');
    const approvalId = (await rt.engine.status()).approvals[0]!.approvalId;
    await rt.bus.execute({ type: 'approval.resolve', approvalId, decision: 'approve' }, 'cli');
    await expect(
      rt.bus.execute({ type: 'approval.resolve', approvalId, decision: 'deny' }, 'cli'),
    ).rejects.toThrow(/already approved/);
  });

  it('denies anything still pending when the daemon shuts down', async () => {
    // An approval nobody answered is not a yes. Leaving the promise unsettled
    // would hang the extension instead.
    const rt = await boot();
    const decision = rt.engine.requestUserApproval({ title: 'unanswered', detail: '' }, 'x');
    await rt.dispose();
    runtime = undefined;
    await expect(decision).resolves.toBe(false);
  });

  it('rejects an unknown approval id', async () => {
    const rt = await boot();
    await expect(
      rt.bus.execute({ type: 'approval.resolve', approvalId: 'nope', decision: 'approve' }, 'cli'),
    ).rejects.toThrow(/no approval/);
  });
});
