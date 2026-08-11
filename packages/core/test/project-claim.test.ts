import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bundledPluginsDir } from '../src/paths.js';
import { findProjectVcs } from '../src/plugins/detect.js';
import { createRuntime, type Runtime } from '../src/runtime.js';

/**
 * A directory nobody claimed, and what it used to cost.
 *
 * One `pied propose` in a scratch folder registered it as a project, took port
 * 4519, wrote an event log into it, and recorded a plan against it — so back in
 * the repository `pied reject-plan <id>` answered `no plan`. The engine did warn,
 * to the daemon's stderr, which is not somewhere the person who ran the command
 * reads. Nothing that creates work may start from a directory where a worker could
 * never be given a workspace.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plugins');

let base: string;
let plain: string;
let repo: string;
let runtime: Runtime | undefined;
const savedHome = process.env['PIED_HOME'];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pied-claim-'));
  plain = join(base, 'plain');
  repo = join(base, 'repo');
  mkdirSync(plain, { recursive: true });
  execFileSync('git', ['init', repo], { windowsHide: true });
  process.env['PIED_HOME'] = join(base, 'home');
  mkdirSync(process.env['PIED_HOME'], { recursive: true });
});

afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
  if (savedHome === undefined) delete process.env['PIED_HOME'];
  else process.env['PIED_HOME'] = savedHome;
  rmSync(base, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
});

describe('finding out whether a directory is a project', () => {
  it('answers without a runtime, a port, or an event log', async () => {
    // All three are what the answer has to come before: opening an event log is
    // what leaves `.pied/pied.sqlite` in a folder nobody works in, and reserving a
    // port is what puts that folder in the registry.
    expect(await findProjectVcs(repo)).toBe('git');
    expect(await findProjectVcs(plain)).toBeUndefined();
  });
});

describe('refusing to create work where none could be done', () => {
  it('refuses a plan, a proposal and a dispatch, whichever surface asked', async () => {
    runtime = await createRuntime({
      projectDir: plain,
      eventLogPath: join(base, 'events.sqlite'),
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });

    const task = {
      taskId: 't1',
      title: 'x',
      instruction: 'do it',
      provider: 'fake',
    };

    // The engine rather than the CLI, so the browser and MCP get the same answer —
    // and it names the directory, because "no vcs plugin claimed it" is only useful
    // if you can see it was not the one you meant.
    await expect(runtime.bus.execute({ type: 'plan.propose', tasks: [task] }, 'cli')).rejects.toThrow(
      /no vcs plugin claimed/,
    );
    await expect(runtime.bus.execute({ type: 'agent.dispatch', task }, 'cli')).rejects.toThrow(
      /no vcs plugin claimed/,
    );
    await expect(
      runtime.bus.execute({ type: 'plan.request', request: 'do something' }, 'cli'),
    ).rejects.toThrow(/no vcs plugin claimed/);
    await expect(runtime.bus.execute({ type: 'plan.propose', tasks: [task] }, 'mcp')).rejects.toThrow(
      /no vcs plugin claimed/,
    );

    // Nothing was recorded, which is the point: a plan id for work that can never
    // run is worse than an error, because the id looks like progress.
    expect(runtime.engine.events(0).some((e) => e.event.type === 'plan.proposed')).toBe(false);
  });

  it('leaves the read-only commands working, because they are how you diagnose it', async () => {
    // Refusing `doctor` here would take away the tool the error points at.
    runtime = await createRuntime({
      projectDir: plain,
      eventLogPath: join(base, 'events2.sqlite'),
      pluginDirs: [bundledPluginsDir(), FIXTURES],
    });
    const status = await runtime.bus.execute({ type: 'query.status' }, 'cli');
    expect(status.agents).toEqual([]);
    const report = await runtime.bus.execute({ type: 'doctor.run' }, 'cli');
    expect(report.checks.find((c) => c.id === 'vcs.detected')?.status).toBe('fail');
  });
});
