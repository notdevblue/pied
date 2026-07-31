import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonClient } from '@pied/cli/client';
import type { Command, StatusSnapshot, TaskSpec } from '@pied/shared';
import { App } from '../src/app.js';

/**
 * Drawn, not just typechecked.
 *
 * The layout maths is the part that fails silently: a pane one row taller than
 * the space it was given does not throw, it makes ink drop the top line. These
 * assertions look at the frame the user would see.
 */

const ESC = String.fromCharCode(27);
const ENTER = '\r';
const RIGHT = `${ESC}[C`;
const DOWN = `${ESC}[B`;

function spec(taskId: string, title: string): TaskSpec {
  return { taskId, title, instruction: `do ${taskId}`, provider: 'claude' };
}

function fakeClient(snapshot: StatusSnapshot, calls: Command[]): DaemonClient {
  return {
    execute: async (c: Command) => {
      calls.push(c);
      if (c.type === 'query.status') return snapshot;
      if (c.type === 'query.events') return { events: [] };
      return { ok: true };
    },
    onMessage: () => undefined,
    onClose: () => undefined,
    close: () => undefined,
  } as unknown as DaemonClient;
}

const snapshot: StatusSnapshot = {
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
  plans: [
    { planId: 'p-77', origin: 'orchestrator', status: 'proposed', tasks: [spec('t1', 'first')] },
  ],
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
    {
      agentId: 't-plan',
      planId: 'p-77',
      spec: spec('t-plan', 'split the login work'),
      kind: 'orchestrator',
      state: 'RUNNING',
      changedFiles: [],
      pending: [],
    },
  ],
};

const rendered: { unmount: () => void }[] = [];

async function open(calls: Command[]) {
  const r = render(createElement(App, { client: fakeClient(snapshot, calls), url: 'http://x' }));
  rendered.push(r);
  await tick();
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
  it('shows the gates, the rail and the pinned question at once', async () => {
    const r = await open([]);
    // Cursor starts on the outbound approval, so its detail is what is shown.
    expect(r.lastFrame()).toContain('waiting on you');
    expect(r.lastFrame()).toContain('post to #eng');
    expect(r.lastFrame()).toContain('1 task(s) from orchestrator');
    expect(r.lastFrame()).toContain('fix the login redirect');
    expect(r.lastFrame()).toContain('Nothing has been sent yet');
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
    const r = await open([]);
    resize(r, cols, rows);
    await tick();
    // Every row of the transcript is a place a stray line could hide.
    await press(r, DOWN, DOWN);
    const frame = (r.lastFrame() ?? '').split('\n');
    expect(frame.length).toBeLessThanOrEqual(rows);
    for (const line of frame) expect(stripAnsi(line).length).toBeLessThanOrEqual(cols);
  });

  it('marks the orchestrator, the way the other two surfaces do', async () => {
    const r = await open([]);
    await press(r, DOWN, DOWN, DOWN, DOWN);
    const frame = r.lastFrame() ?? '';
    expect(frame).toContain('plan split the login work');
    expect(frame).toContain('orchestrator');
  });

  it('draws the question block with its heading, not one line short of it', async () => {
    const r = await open([]);
    await press(r, DOWN, DOWN);
    const frame = r.lastFrame() ?? '';
    expect(frame).toContain('question');
    expect(frame).toContain('Which name?');
    expect(frame).toContain('1) resolveTarget');
  });
});

describe('the human gates', () => {
  it('does not publish on a single keystroke', async () => {
    const calls: Command[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN, DOWN);
    await press(r, ENTER);
    expect(r.lastFrame()).toContain('Publish t-pub?');

    // Focus starts on `cancel`, so the same key that opened it closes it.
    await press(r, ENTER);
    expect(r.lastFrame()).not.toContain('Publish t-pub?');
    expect(calls.some((c) => c.type === 'publish.approve')).toBe(false);
  });

  it('publishes only after the user moves to the approve choice', async () => {
    const calls: Command[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN, DOWN);
    await press(r, ENTER);
    await press(r, RIGHT, RIGHT);
    await press(r, ENTER);
    expect(calls).toContainEqual({ type: 'publish.approve', agentId: 't-pub' });
  });

  it('answers with an option when its number is pressed', async () => {
    const calls: Command[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN);
    await press(r, '2');
    expect(calls).toContainEqual({
      type: 'agent.answer',
      agentId: 't-ask',
      requestId: 'r-1',
      text: 'findTarget',
    });
  });
});

describe('modes', () => {
  it('shows which target the next enter is for', async () => {
    const r = await open([]);
    await press(r, '/');
    expect(r.lastFrame()).toContain('plan>');

    await press(r, ESC, DOWN, DOWN);
    await press(r, ENTER);
    expect(r.lastFrame()).toContain('answer t-ask>');
  });

  it('will not interrupt an agent that is not running', async () => {
    const calls: Command[] = [];
    const r = await open(calls);
    await press(r, DOWN, DOWN);
    await press(r, ESC);
    expect(calls.some((c) => c.type === 'agent.interrupt')).toBe(false);
  });
});
