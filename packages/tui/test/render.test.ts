import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonClient } from '@pied/cli/client';
import type { ProjectEntry } from '@pied/core';
import type { Command, DomainEvent, StatusSnapshot, StoredEvent, TaskSpec } from '@pied/shared';
import { App } from '../src/app.js';
import type { ClientFactory } from '../src/fleet.js';

/**
 * Drawn, not just typechecked.
 *
 * Two things here have caught real bugs and survive any layout: the frame must
 * fit the terminal at several sizes, and no frame may contain SGR 2. The rest
 * follows the flow a person walks — open, choose a project, type, act on a card.
 */

const ESC = String.fromCharCode(27);
const ENTER = '\r';
const CTRL_J = '\n';
const DOWN = `${ESC}[B`;
const RIGHT = `${ESC}[C`;
const SHIFT_DOWN = `${ESC}[1;2B`;
const FAINT = `${ESC}[2m`;

function spec(taskId: string, title: string, instruction = `do ${taskId}`): TaskSpec {
  return { taskId, title, instruction, provider: 'claude' };
}

function entry(name: string, port: number): ProjectEntry {
  return { dir: `D:/w/${name}`, name, port, lastSeen: '2026-07-31T00:00:00Z' };
}

const PIED = entry('pied', 4517);
const VANTAGE = entry('vantage', 4518);
const DEAD = entry('archive', 4519);

const snapshots: Record<string, StatusSnapshot> = {
  [PIED.dir]: {
    capacity: null,
    approvals: [
      {
        approvalId: 'ap-1',
        pluginId: 'slack',
        title: 'post to #eng',
        detail: 'published t-ms8n',
        outboundTo: '#eng',
        requestedAt: '09:00',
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
          {
            requestId: 'r-1',
            kind: 'ask',
            text: 'Which name?',
            options: ['resolveTarget', 'findTarget'],
          },
        ],
        queued: [],
      },
      {
        agentId: 't-pub',
        planId: 'p-1',
        spec: spec('t-pub', 'add a regression test'),
        kind: 'worker',
        state: 'AWAITING_APPROVAL',
        // Enough files to overrun a short terminal: the pinned card has to
        // clip rather than push the input off the bottom.
        changedFiles: [
          'src/auth/redirect.ts',
          'src/auth/session.ts',
          'src/auth/token.ts',
          'test/auth/redirect.test.ts',
          'docs/auth.md',
        ],
        pending: [],
        queued: [],
      },
    ],
  },
  [VANTAGE.dir]: { capacity: null, approvals: [], plans: [], agents: [] },
};

const events: Record<string, StoredEvent<DomainEvent>[]> = {
  [PIED.dir]: [
    {
      seq: 1,
      at: 'x',
      event: {
        type: 'agent.created',
        agentId: 'orch',
        planId: 'p-0',
        kind: 'orchestrator',
        spec: spec('orch', 'plan', 'fix the redirect and add a test'),
      },
    },
  ],
  [VANTAGE.dir]: [],
};

function factory(calls: { dir: string; command: Command }[]): ClientFactory {
  return (e) =>
    ({
      connect: async () => {
        if (e.dir === DEAD.dir) throw new Error(`no daemon on 127.0.0.1:${e.port}`);
      },
      execute: async (c: Command) => {
        calls.push({ dir: e.dir, command: c });
        if (c.type === 'query.status') return snapshots[e.dir];
        if (c.type === 'query.events') return { events: events[e.dir] ?? [] };
        if (c.type === 'query.diff') return { diff: '--- a\n+++ b\n+one line' };
        if (c.type === 'plan.request') return { agentId: 'orch' };
        return { ok: true };
      },
      onMessage: () => undefined,
      onClose: () => undefined,
      close: () => undefined,
    }) as unknown as DaemonClient;
}

const rendered: { unmount: () => void }[] = [];

async function open(calls: { dir: string; command: Command }[] = []) {
  const r = render(
    createElement(App, {
      entries: [PIED, VANTAGE, DEAD],
      startDir: PIED.dir,
      theme: 'dark' as const,
      settings: { theme: 'dark' as const },
      firstRun: false,
      createClient: factory(calls),
    }),
  );
  rendered.push(r);
  await tick(60);
  return r;
}

function resize(r: { stdout: unknown }, cols: number, rows: number): void {
  const out = r.stdout as NodeJS.EventEmitter;
  Object.defineProperty(out, 'columns', { value: cols, configurable: true });
  Object.defineProperty(out, 'rows', { value: rows, configurable: true });
  out.emit('resize');
}

const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');
const plain = (r: { lastFrame: () => string | undefined }): string =>
  (r.lastFrame() ?? '').replace(ANSI, '');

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

const type = (r: { stdin: { write: (s: string) => void } }, text: string) =>
  press(r, ...text.split(''));

afterEach(() => {
  for (const r of rendered.splice(0)) r.unmount();
});

describe('opening it', () => {
  it('starts on the projects list and says what to do', async () => {
    const r = await open();
    const frame = plain(r);
    expect(frame).toContain('pied');
    expect(frame).toContain('vantage');
    expect(frame).toContain('archive');
    expect(frame).toContain('↑↓ choose · ⏎ open · a add · x remove · ctrl+c quit');
  });

  it('marks a project with no daemon rather than hiding it', async () => {
    const r = await open();
    expect(plain(r)).toMatch(/archive\s+off/);
  });

  it('opens a three-pane workbench with the input asking for words', async () => {
    const r = await open();
    await press(r, ENTER);
    const frame = plain(r);
    expect(frame).toContain('Project');
    expect(frame).toContain('Agents');
    expect(frame).toContain('Chat');
    expect(frame).toContain('needs you (4)');
    expect(frame).toContain('what needs doing?');
    // A card is up, so enter decides it; the footer says so rather than
    // offering `⏎ send`, which is not what the key does right now.
    expect(frame).toContain('⏎ decide');
  });
});

describe('the conversation', () => {
  it('sends what you type to the orchestrator', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, ENTER);
    await type(r, 'make the docs match');
    await press(r, ENTER);
    expect(calls).toContainEqual({
      dir: PIED.dir,
      command: { type: 'plan.request', request: 'make the docs match' },
    });
  });

  it('acknowledges a request before the daemon has streamed its first agent event', async () => {
    const r = await open();
    await press(r, ENTER);
    await type(r, 'make the docs match');
    await press(r, ENTER);
    await tick();
    expect(plain(r)).toContain('orchestrator accepted the request');
  });

  it('switches the visible agent without taking focus from the prompt', async () => {
    const r = await open();
    await press(r, ENTER);
    expect(plain(r)).toContain('Chat · fix the login redirect');
    await press(r, SHIFT_DOWN);
    expect(plain(r)).toContain('Chat · add a regression test');
    await type(r, 'still typing');
    expect(plain(r)).toContain('> still typing');
  });

  it('takes several lines, because ctrl+j is not enter', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, ENTER);
    await press(r, 'a', CTRL_J, 'b', ENTER);
    expect(calls).toContainEqual({
      dir: PIED.dir,
      command: { type: 'plan.request', request: 'a\nb' },
    });
  });

  it('shows the command menu the moment a line starts with a slash', async () => {
    const r = await open();
    await press(r, ENTER, '/');
    const frame = plain(r);
    expect(frame).toContain('/agents');
    expect(frame).toContain('/theme');
  });

  it('leaves a slash alone in the middle of a sentence', async () => {
    const r = await open();
    await press(r, ENTER);
    await type(r, 'the a/b test');
    expect(plain(r)).not.toContain('/projects  switch');
  });
});

describe('the gate cards', () => {
  /**
   * The card is pinned under its own divider, out of the conversation.
   *
   * Inline, the one thing on screen that needed a decision looked exactly like
   * everything the agents happened to say, and scrolled off as they said more.
   * Its keys live in the footer now: the card can be clipped on a short
   * terminal, and a key hint that might not be drawn is worse than none.
   */
  it('pins the live card away from the conversation, with its keys in the footer', async () => {
    const r = await open();
    await press(r, ENTER);
    const frame = plain(r);
    expect(frame).toContain('needs you');
    expect(frame).toContain('Which name?');
    // One place to look for what enter does, not two that can disagree.
    expect(frame.match(/⏎ /g)?.length).toBe(1);
    expect(frame).toContain('⏎ decide');
  });

  /**
   * The footer has to describe the key, not the usual case.
   *
   * With text typed, enter sends — the card is still there but is no longer
   * what enter reaches, and a footer still promising `⏎ decide` would be
   * telling the user the wrong thing at the moment they act on it.
   */
  it('stops offering the card once there is something to send', async () => {
    const r = await open();
    await press(r, ENTER);
    await type(r, 'one more thing');
    const frame = plain(r);
    expect(frame).toContain('needs you');
    expect(frame).not.toContain('⏎ decide');
    expect(frame).toContain('⏎ send');
  });

  it('answers the question the card belongs to', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, ENTER, ENTER);
    expect(plain(r)).toContain('answer t-ask >');
    await type(r, 'resolveTarget');
    await press(r, ENTER);
    expect(calls).toContainEqual({
      dir: PIED.dir,
      command: { type: 'agent.answer', agentId: 't-ask', requestId: 'r-1', text: 'resolveTarget' },
    });
  });

  /**
   * The card is the confirm.
   *
   * It names the files and only answers while it is the selected one, so there
   * is no separate dialog — but a key must never reach a card the user is not
   * looking at, which is what this pins down.
   */
  it('publishes the card you are on, and only after you move to it', async () => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, ENTER);

    // Card 1 is the question; enter there opens an answer, it does not publish.
    await press(r, ENTER);
    expect(calls.some((c) => c.command.type === 'publish.approve')).toBe(false);
    expect(plain(r)).toContain('answer t-ask >');

    // The publish card opens a choice row focused on cancel; the same key that
    // opened it therefore closes it rather than pushing.
    await press(r, ESC, DOWN, ENTER);
    expect(plain(r)).toContain('approve publish');
    await press(r, ENTER);
    expect(calls.some((c) => c.command.type === 'publish.approve')).toBe(false);

    await press(r, ENTER, RIGHT, RIGHT, RIGHT, ENTER);
    expect(calls).toContainEqual({
      dir: PIED.dir,
      command: { type: 'publish.approve', agentId: 't-pub' },
    });
  });

  /**
   * A message has to be allowed to begin with any character.
   *
   * The first cut gave the selected card `x`, `d` and the digits whenever the
   * input was empty, so those letters could not start a sentence — a hidden
   * mode. Only enter reaches a card now.
   */
  it.each(['x', 'd', '2'])('lets a message start with %s', async (ch) => {
    const calls: { dir: string; command: Command }[] = [];
    const r = await open(calls);
    await press(r, ENTER);
    await type(r, `${ch}yz`);
    expect(plain(r)).toContain(`> ${ch}yz`);
    expect(calls.every((c) => c.command.type.startsWith('query.'))).toBe(true);
  });

  it('cycles through the queue and says how many are left', async () => {
    const r = await open();
    await press(r, ENTER);
    expect(plain(r)).toContain('card 1/4');
    await press(r, DOWN);
    expect(plain(r)).toContain('card 2/4');
    expect(plain(r)).toContain('⏎ decide');
  });
});

describe('the drill-in', () => {
  it('lists agents and opens one transcript', async () => {
    const r = await open();
    await press(r, ENTER);
    await type(r, '/agents');
    await press(r, ENTER);
    expect(plain(r)).toContain('BLOCKED_ON_USER');
    await press(r, ENTER);
    expect(plain(r)).toContain('esc back');
  });

  /**
   * The pane that made this screen worth two columns.
   *
   * A list of names and states answers "which agents exist" and nothing about
   * what any of them is doing — so the answer had to be opened one agent at a
   * time. This checks the highlighted agent's own situation is on screen without
   * stepping into it.
   */
  it('shows what the highlighted agent is doing beside the list', async () => {
    const r = await open();
    resize(r, 120, 30);
    await tick();
    await press(r, ENTER);
    await type(r, '/agents');
    await press(r, ENTER);
    const frame = plain(r);
    // The first fixture agent is blocked on a question, which outranks anything
    // else it might have been doing: it is the one thing that will not move.
    expect(frame).toContain('waiting on you');
    expect(frame).toContain('Which name?');
    // Moving the cursor moves the pane with it, onto an agent with a diff.
    await press(r, DOWN);
    const second = plain(r);
    expect(second).toContain('file(s) changed');
    expect(second).toContain('src/auth/redirect.ts');
  });

  it('drops the detail pane rather than overflowing a narrow terminal', async () => {
    const r = await open();
    resize(r, 60, 20);
    await tick();
    await press(r, ENTER);
    await type(r, '/agents');
    await press(r, ENTER);
    const frame = plain(r);
    expect(frame).toContain('agents');
    // The list survives; the pane that cannot fit is the one that goes.
    expect(frame).not.toContain('waiting on you');
  });
});

/**
 * A project you cannot reach.
 *
 * An empty conversation and an unreachable one looked identical, so pressing
 * enter on a stopped project landed you on a blank screen that explained
 * nothing and answered no key.
 */
describe('when the daemon is not there', () => {
  it('says so, and offers the one key that helps', async () => {
    const r = render(
      createElement(App, {
        entries: [DEAD],
        startDir: DEAD.dir,
        theme: 'dark' as const,
        settings: { theme: 'dark' as const },
      firstRun: false,
        createClient: factory([]),
      }),
    );
    rendered.push(r);
    await tick(80);
    await press(r, ENTER);
    const frame = plain(r);
    expect(frame).toContain('not connected');
    expect(frame).toContain(`No daemon is answering on port ${DEAD.port}`);
    expect(frame).toContain('⏎ try again · esc back');
    // And it does not pretend there is somewhere to type.
    expect(frame).not.toContain('what needs doing?');
  });
});

describe('removing a project', () => {
  it('confirms first, and says the history is not what is going away', async () => {
    const r = await open();
    await press(r, 'x');
    const frame = plain(r);
    expect(frame).toContain('Remove pied from the list?');
    expect(frame).toContain('stays where it is');
    // Focus starts on cancel, so the key that opened it closes it.
    expect(frame).toContain('cancel');
    await press(r, ENTER);
    expect(plain(r)).not.toContain('Remove pied from the list?');
    expect(plain(r)).toContain('pied');
  });

  /**
   * A row is one row.
   *
   * A daemon's error can be a paragraph, and this screen is exactly as tall as
   * the terminal — an untruncated one wrapped to four lines and pushed the
   * confirm dialog off the bottom, so pressing x looked like it did nothing.
   */
  it('keeps a long failure on a single row', async () => {
    const r = await open();
    await tick(60);
    const frame = plain(r);
    expect(frame.split('\n').length).toBeLessThanOrEqual(24);
    // The footer is what gets pushed off, so it is the thing to check for.
    expect(frame).toContain('ctrl+c quit');
  });

  /**
   * The row has to go on the keystroke, not on the next launch.
   *
   * The fleet's slot map only ever grew — fine while the registry only ever
   * grew — and the list was built from it, so a removed project stayed on
   * screen. The list comes from the registry now and the map catches up after.
   */
  it('drops the row as soon as it is confirmed', async () => {
    const r = await open();
    // Move to the second project so the first stays as a control.
    await press(r, DOWN);
    expect(plain(r)).toContain('vantage');
    await press(r, 'x');
    await press(r, RIGHT, ENTER);
    const after = plain(r);
    expect(after).not.toContain('vantage');
    expect(after).toContain('pied');
  });
});

describe('the frame', () => {
  /**
   * The guard for the bug this file was written after: a pane one row taller
   * than the space it was given does not throw, it makes ink drop the top line.
   */
  it.each([
    [100, 24],
    [100, 40],
    [68, 26],
    [50, 16],
    [46, 12],
  ])('fits the terminal exactly at %ix%i', async (cols, rows) => {
    const r = await open();
    resize(r, cols, rows);
    await tick();
    await press(r, ENTER);
    const frame = (r.lastFrame() ?? '').split('\n');
    expect(frame.length).toBeLessThanOrEqual(rows);
    for (const line of frame) expect(line.replace(ANSI, '').length).toBeLessThanOrEqual(cols);
  });

  /**
   * The agent list, which has the same arithmetic to get wrong twice over.
   *
   * Its detail pane is built from an agent's whole history, so its natural height
   * is unbounded — and the second column only exists above a width threshold, so
   * both sides of that threshold have to be checked.
   */
  it.each([
    [100, 24],
    [120, 40],
    [72, 20],
    [70, 14],
    [46, 12],
  ])('fits the terminal on the agent list at %ix%i', async (cols, rows) => {
    const r = await open();
    resize(r, cols, rows);
    await tick();
    await press(r, ENTER);
    await type(r, '/agents');
    await press(r, ENTER);
    const frame = (r.lastFrame() ?? '').split('\n');
    expect(frame.length).toBeLessThanOrEqual(rows);
    for (const line of frame) expect(line.replace(ANSI, '').length).toBeLessThanOrEqual(cols);
  });
});

/**
 * Contrast is a promise this file can keep: a 7:1 ratio needs a background we
 * do not know, but SGR 2 is what made the old frames hard to read and its
 * absence is checkable.
 */
describe('contrast', () => {
  it('never renders faint text, on any screen', async () => {
    const r = await open();
    expect(r.lastFrame() ?? '').not.toContain(FAINT);
    await press(r, ENTER);
    expect(r.lastFrame() ?? '').not.toContain(FAINT);
    await type(r, '/agents');
    await press(r, ENTER);
    expect(r.lastFrame() ?? '').not.toContain(FAINT);
  });
});
