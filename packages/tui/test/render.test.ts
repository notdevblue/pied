import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonClient } from '@pied/cli/client';
import type { ProjectEntry } from '@pied/core';
import type { Command, StatusSnapshot, TaskSpec } from '@pied/shared';
import { App } from '../src/app.js';
import type { ClientFactory } from '../src/fleet.js';

/**
 * Drawn, not just typechecked.
 *
 * The layout maths is the part that fails silently: a pane one row taller than
 * the space it was given does not throw, it makes ink drop the top line. These
 * assertions look at the frame the user would see.
 */

const ESC = String.fromCharCode(27);
const ENTER = '\r';
const CTRL_J = '\n';
const RIGHT = `${ESC}[C`;
const DOWN = `${ESC}[B`;
const TAB = '\t';

function spec(taskId: string, title: string): TaskSpec {
  return { taskId, title, instruction: `do ${taskId}`, provider: 'claude' };
}

function entry(name: string, port: number): ProjectEntry {
  return { dir: `D:/w/${name}`, name, port, lastSeen: '2026-07-31T00:00:00Z' };
}

const PIED = entry('pied', 4517);
const VANTAGE = entry('vantage', 4518);
const DEAD = entry('dead', 4519);

const snapshots: Record<string, StatusSnapshot> = {
  [PIED.dir]: {
    capacity: { available: null, total: null },
    approvals: [
      {
        approvalId: 'ap-1',
        pluginId: 'slack',
        title: 'post to #eng',
        detail: 'published t-ms8n',
        outboundTo: '#eng',
        requestedAt: '2026-07-31T09:00:00Z',
      },
    ],
    plans: [{ planId: 'p-77', origin: 'orchestrator', status: 'proposed', tasks: [spec('t1', 'first')] }],
    agents: [
      {
        agentId: 't-ask',
        planId: 'p-1',
        spec: spec('t-ask', 'fix the login redirect'),
        kind: 'worker',
        state: 'BLOCKED_ON_USER',
        changedFiles: [],
        pending: [
          { requestId: 'r-1', kind: 'ask', text: 'Which name?', options: ['resolveTarget', 'findTarget'] },
        ],
      },
      {
        agentId: 't-pub',
        planId: 'p-1',
        spec: spec('t-pub', 'add a regression test'),
        kind: 'worker',
        state: 'AWAITING_APPROVAL',
        changedFiles: ['src/auth/redirect.ts'],
        pending: [],
      },
    ],
  },
  [VANTAGE.dir]: {
    capacity: null,
    approvals: [],
    plans: [],
    agents: [
      {
        agentId: 't-plan',
        planId: 'p-9',
        spec: spec('t-plan', 'split the login work'),
        kind: 'orchestrator',
        state: 'RUNNING',
        changedFiles: [],
        pending: [],
      },
    ],
  },
};

/** Every project answers except `dead`, which refuses like a daemon that is down. */
function factory(calls: { dir: string; command: Command }[]): ClientFactory {
  return (e) =>
    ({
      connect: async () => {
        if (e.dir === DEAD.dir) throw new Error(`no daemon on 127.0.0.1:${e.port}`);
      },
      execute: async (c: Command) => {
        calls.push({ dir: e.dir, command: c });
        if (c.type === 'query.status') return snapshots[e.dir];
        if (c.type === 'query.events') return { events: [] };
        return { ok: true };
      },
      onMessage: () => undefined,
      onClose: () => undefined,
      close: () => undefined,
    }) as unknown as DaemonClient;
}

const rendered: { unmount: () => void }[] = [];

async function open(calls: { dir: string; command: Command }[] = [], entries = [PIED, VANTAGE, DEAD]) {
  const r = render(
    createElement(App, {
      entries,
      startDir: PIED.dir,
      theme: 'dark' as const,
      settings: { theme: 'dark' as const },
      createClient: factory(calls),
    }),
  );
  rendered.push(r);
  await tick(60);
  return r;
}

/** ink-testing-library pins columns at 100 and leaves rows unset. */
function resize(r: { stdout: unknown }, cols: number, rows: number): void {
  const out = r.stdout as NodeJS.EventEmitter;
  Object.defineProperty(out, 'columns', { value: cols, configurable: true });
  Object.defineProperty(out, 'rows', { value: rows, configurable: true });
  out.emit('resize');
}

const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

async function tick(ms = 30): Promise<void> {
  await new Promise((res) => setTimeout(res, ms));
}

/** One key, one frame — a burst inside a single tick would all read stale state. */
async function press(r: { stdin: { write: (s: string) => void } }, ...keys: string[]) {
  for (const k of keys) {
    r.stdin.write(k);
    await tick();
  }
}

afterEach(() => {
  for (const r of rendered.splice(0)) r.unmount();
});

describe('the frame', () => {
  it('shows every project, its agents, and the gates pooled above them', async () => {
    const r = await open();
    const frame = stripAnsi(r.lastFrame() ?? '');
    expect(frame).toContain('waiting on you');
    expect(frame).toContain('post to #eng');
    expect(frame).toContain('pied');
    expect(frame).toContain('vantage');
    expect(frame).toContain('fix the login redirect');
    // Which project a gate belongs to has to be on the row, not somewhere else.
    expect(frame).toMatch(/pied\s+slack/);
  });

  it('marks a project with no daemon rather than hiding it', async () => {
    const r = await open();
    const frame = stripAnsi(r.lastFrame() ?? '');
    expect(frame).toContain('dead');
    expect(frame).toContain('(off)');
  });

  it('counts only connected projects in the header', async () => {
    const r = await open();
    expect(stripAnsi(r.lastFrame() ?? '')).toContain('2/3 projects');
  });

  /**
   * The guard for the bug this file was written after.
   *
   * A pane one row taller than the space it was given does not throw — yoga
   * silently drops the top line, which showed up as a question block missing
   * its heading. Counting the frame at several sizes is what catches the next
   * off-by-one, including the narrow layout where the rail is gone.
   */
  it.each([
    [100, 24],
    [100, 40],
    [68, 26],
    [50, 16],
  ])('fits the terminal exactly at %ix%i', async (cols, rows) => {
    const r = await open();
    resize(r, cols, rows);
    await tick();
    await press(r, DOWN, DOWN, DOWN);
    const frame = (r.lastFrame() ?? '').split('\n');
    expect(frame.length).toBeLessThanOrEqual(rows);
    for (const line of frame) expect(stripAnsi(line).length).toBeLessThanOrEqual(cols);
  });

  it('draws the question block with its heading, not one line short of it', async () => {
    const r = await open();
    await press(r, DOWN, DOWN, DOWN);
    const frame = stripAnsi(r.lastFrame() ?? '');
    expect(frame).toContain('question');
    expect(frame).toContain('Which name?');
    expect(frame).toContain('1) resolveTarget');
  });

  it('marks the orchestrator, the way the other two surfaces do', async () => {
    const r = await open();
    await press(r, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN);
    const frame = stripAnsi(r.lastFrame() ?? '');
    expect(frame).toContain('plan split the login work');
    expect(frame).toContain('orchestrator');
  });
});

/**
 * Contrast is a promise this file can keep: SGR 2 is what made the old frames
 * hard to read, and its absence is checkable even though a ratio is not.
 */
describe('contrast', () => {
  const FAINT = `${ESC}[2m`;

  it('never renders faint text', async () => {
    const r = await open();
    expect(r.lastFrame() ?? '').not.toContain(FAINT);
    await press(r, DOWN, DOWN, DOWN);
    expect(r.lastFrame() ?? '').not.toContain(FAINT);
  });

  it('has no faint text in the composer either', async () => {
    const r = await open();
    await press(r, 'n');
    expect(r.lastFrame() ?? '').not.toContain(FAINT);
  });
});

describe('the human gates', () => {
  it('does not publish on a single keystroke', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN, DOWN, DOWN);
    await press(r, ENTER);
    expect(stripAnsi(r.lastFrame() ?? '')).toContain('Publish t-pub');

    // Focus starts on `cancel`, so the same key that opened it closes it.
    await press(r, ENTER);
    expect(stripAnsi(r.lastFrame() ?? '')).not.toContain('Publish t-pub');
    expect(calls.some((c) => c.command.type === 'publish.approve')).toBe(false);
  });

  it('publishes only after the user moves to the approve choice', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN, DOWN, DOWN);
    await press(r, ENTER);
    await press(r, RIGHT, RIGHT);
    await press(r, ENTER);
    expect(calls).toContainEqual({
      dir: PIED.dir,
      command: { type: 'publish.approve', agentId: 't-pub' },
    });
  });

  it('sends the command to the project the row belongs to', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN, DOWN);
    await press(r, '2');
    expect(calls).toContainEqual({
      dir: PIED.dir,
      command: { type: 'agent.answer', agentId: 't-ask', requestId: 'r-1', text: 'findTarget' },
    });
  });
});

describe('the plan composer', () => {
  it('opens as its own screen with a project to choose', async () => {
    const r = await open();
    await press(r, 'n');
    const frame = stripAnsi(r.lastFrame() ?? '');
    expect(frame).toContain('new plan');
    expect(frame).toContain('project');
    expect(frame).toContain('What needs doing?');
    expect(frame).toContain('3 registered, 2 running');
  });

  it('takes several lines, because ctrl+j is not enter', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, 'n', 'a', CTRL_J, 'b');
    expect(stripAnsi(r.lastFrame() ?? '')).toContain('a');
    await press(r, ENTER);
    expect(calls).toContainEqual({
      dir: PIED.dir,
      command: { type: 'plan.request', request: 'a\nb' },
    });
  });

  it('sends to whichever project is selected, not to the one under the cursor', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, 'n');
    await press(r, TAB); // request -> model
    await press(r, TAB); // model -> project
    await press(r, RIGHT);
    await press(r, TAB); // back to request
    await press(r, 'x');
    await press(r, ENTER);
    expect(calls.some((c) => c.command.type === 'plan.request' && c.dir === VANTAGE.dir)).toBe(true);
  });

  it('will not send an empty request', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, 'n');
    await press(r, ENTER);
    expect(stripAnsi(r.lastFrame() ?? '')).toContain('new plan');
    expect(calls.some((c) => c.command.type === 'plan.request')).toBe(false);
  });
});

describe('modes', () => {
  it('says which agent the next enter answers', async () => {
    const r = await open();
    await press(r, DOWN, DOWN, DOWN);
    await press(r, ENTER);
    expect(stripAnsi(r.lastFrame() ?? '')).toContain('answer t-ask>');
  });

  it('will not interrupt an agent that is not running', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN, DOWN);
    await press(r, ESC);
    expect(calls.some((c) => c.command.type === 'agent.interrupt')).toBe(false);
  });
});
