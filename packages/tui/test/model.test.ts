import { describe, expect, it } from 'vitest';
import type { AgentSnapshot, StatusSnapshot, TaskSpec } from '@pied/shared';
import type { ProjectView } from '../src/fleet.js';
import {
  actionFor,
  buildRows,
  canInterrupt,
  clampScroll,
  fleetSummary,
  geometry,
  initialCursor,
  keepCursor,
  moveCursor,
  pinnedFor,
  railRows,
  visibleSlice,
  wrap,
} from '../src/model.js';
import { EMPTY_DRAFT, applyKey } from '../src/input.js';
import { detectTheme } from '../src/theme.js';
import { resolveTheme } from '../src/settings.js';

function spec(taskId: string, title = taskId): TaskSpec {
  return { taskId, title, instruction: `do ${taskId}`, provider: 'claude' };
}

function agent(id: string, over: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return {
    agentId: id,
    planId: 'p1',
    spec: spec(id),
    kind: 'worker',
    state: 'RUNNING',
    changedFiles: [],
    pending: [],
    ...over,
  };
}

function project(name: string, snap: Partial<StatusSnapshot> = {}, over: Partial<ProjectView> = {}): ProjectView {
  return {
    entry: { dir: `D:/w/${name}`, name, port: 4517, lastSeen: '2026-07-31T00:00:00Z' },
    status: 'connected',
    detail: undefined,
    snapshot: { agents: [], plans: [], approvals: [], capacity: null, ...snap },
    events: [],
    collapsed: false,
    ...over,
  };
}

const APPROVAL = {
  approvalId: 'ap1',
  pluginId: 'slack',
  title: 'post',
  detail: 'd',
  requestedAt: 'now',
};

describe('rows and selection', () => {
  it('pools every project\u2019s gates above every project\u2019s agents', () => {
    const rows = buildRows([
      project('alpha', { agents: [agent('a1')], approvals: [APPROVAL] }),
      project('beta', {
        agents: [agent('b1')],
        plans: [{ planId: 'pl1', origin: 'cli', tasks: [spec('t1')], status: 'proposed' }],
      }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual([
      'approval',
      'plan',
      'project',
      'agent',
      'project',
      'agent',
    ]);
  });

  it('leaves out plans that are no longer proposed', () => {
    const rows = buildRows([
      project('alpha', { plans: [{ planId: 'pl1', origin: 'cli', tasks: [], status: 'approved' }] }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(['project']);
  });

  it('hides a collapsed project\u2019s agents but keeps its header', () => {
    const rows = buildRows([project('alpha', { agents: [agent('a1')] }, { collapsed: true })]);
    expect(rows.map((r) => r.kind)).toEqual(['project']);
  });

  it('follows the web rule for agents: a question, then a pending publish, then the first', () => {
    const rows = buildRows([
      project('alpha', {
        agents: [
          agent('idle'),
          agent('ready', { state: 'AWAITING_APPROVAL' }),
          agent('asked', {
            state: 'BLOCKED_ON_USER',
            pending: [{ requestId: 'r1', kind: 'ask', text: 'which name?' }],
          }),
        ],
      }),
    ]);
    expect(initialCursor(rows)).toBe('agent:D:/w/alpha:asked');
  });

  it('starts on a gate when there is one, because nothing moves until it is answered', () => {
    const rows = buildRows([
      project('alpha', { agents: [agent('asked', { pending: [{ requestId: 'r', kind: 'ask', text: 'q' }] })] }),
      project('beta', {
        plans: [{ planId: 'pl1', origin: 'mcp', tasks: [spec('t')], status: 'proposed' }],
      }),
    ]);
    expect(initialCursor(rows)).toBe('plan:D:/w/beta:pl1');
  });

  it('keeps the cursor where the user put it and only re-picks when the row is gone', () => {
    const rows = buildRows([project('alpha', { agents: [agent('a'), agent('b')] })]);
    expect(keepCursor(rows, 'agent:D:/w/alpha:b')).toBe('agent:D:/w/alpha:b');
    expect(keepCursor(rows, 'agent:D:/w/alpha:gone')).toBe('agent:D:/w/alpha:a');
  });

  it('moves through project headers and agents alike, without wrapping', () => {
    const rows = buildRows([project('alpha', { agents: [agent('a')] }), project('beta')]);
    const keys = railRows(rows).map((r) => r.key);
    expect(moveCursor(rows, keys[0], -1)).toBe(keys[0]);
    expect(moveCursor(rows, keys[0], 1)).toBe(keys[1]);
    expect(moveCursor(rows, keys[2], 1)).toBe(keys[2]);
  });
});

describe('what enter does', () => {
  it('starts a project that is not answering, and folds one that is', () => {
    const off = buildRows([project('alpha', {}, { status: 'offline' })]);
    expect(actionFor(off[0])).toEqual({ kind: 'connect', dir: 'D:/w/alpha' });
    const on = buildRows([project('alpha')]);
    expect(actionFor(on[0])).toEqual({ kind: 'collapse', dir: 'D:/w/alpha' });
  });

  it('answers a question before anything else the agent is waiting on', () => {
    const rows = buildRows([
      project('alpha', {
        agents: [
          agent('a', {
            state: 'AWAITING_APPROVAL',
            changedFiles: ['x.ts'],
            pending: [{ requestId: 'r1', kind: 'ask', text: 'which?' }],
          }),
        ],
      }),
    ]);
    expect(actionFor(rows[1])).toMatchObject({ kind: 'answer', requestId: 'r1' });
  });

  it('offers the publish gate only in AWAITING_APPROVAL', () => {
    const ready = buildRows([project('alpha', { agents: [agent('a', { state: 'AWAITING_APPROVAL' })] })]);
    expect(actionFor(ready[1])).toMatchObject({ kind: 'publish', agentId: 'a' });
    const running = buildRows([project('alpha', { agents: [agent('a')] })]);
    expect(actionFor(running[1])).toEqual({ kind: 'none' });
  });

  it('treats a permission request as a decision, not a question', () => {
    const rows = buildRows([
      project('alpha', {
        agents: [agent('a', { pending: [{ requestId: 'r1', kind: 'approve', text: 'Bash rm -rf' }] })],
      }),
    ]);
    expect(actionFor(rows[1])).toMatchObject({ kind: 'toolDecision' });
  });

  it('only interrupts something that is running', () => {
    const running = buildRows([project('alpha', { agents: [agent('a')] })]);
    const blocked = buildRows([project('alpha', { agents: [agent('a', { state: 'BLOCKED_ON_USER' })] })]);
    expect(canInterrupt(running[1])).toBe(true);
    expect(canInterrupt(blocked[1])).toBe(false);
    expect(canInterrupt(running[0])).toBe(false); // the project header
  });
});

describe('the header summary', () => {
  it('counts only what is connected, and says how much wants a person', () => {
    const summary = fleetSummary([
      project('alpha', {
        agents: [agent('a', { state: 'AWAITING_APPROVAL' }), agent('b')],
        approvals: [APPROVAL],
      }),
      project('beta', { agents: [agent('c')] }, { status: 'offline' }),
    ]);
    expect(summary).toBe('1/2 projects · 2 agents · 2 waiting');
  });
});

describe('geometry', () => {
  it('drops the rail rather than squeezing it', () => {
    expect(geometry(120, 40, 0).rail).toBeGreaterThan(0);
    expect(geometry(70, 40, 0).rail).toBe(0);
  });

  it('gives the gates their own rows out of the body, not out of the transcript twice', () => {
    const none = geometry(120, 40, 0);
    const two = geometry(120, 40, 2);
    expect(none.body - two.body).toBe(3); // two gates plus their heading
  });

  it('still yields a usable body on a tiny terminal', () => {
    expect(geometry(40, 8, 3).body).toBeGreaterThanOrEqual(1);
  });
});

describe('transcript', () => {
  it('breaks a token that is longer than the pane', () => {
    expect(wrap('a'.repeat(25), 10)).toEqual(['aaaaaaaaaa', 'aaaaaaaaaa', 'aaaaa']);
  });

  it('wraps on words and keeps newlines as breaks', () => {
    expect(wrap('one two three', 7)).toEqual(['one two', 'three']);
    expect(wrap('a\nb', 10)).toEqual(['a', 'b']);
  });

  it('shows the tail by default and slides back by whole lines', () => {
    const lines = ['1', '2', '3', '4', '5'];
    expect(visibleSlice(lines, 2, 0)).toEqual(['4', '5']);
    expect(visibleSlice(lines, 2, 2)).toEqual(['2', '3']);
  });

  it('cannot scroll past the top or below the tail', () => {
    expect(clampScroll(5, 2, 99)).toBe(3);
    expect(clampScroll(5, 2, -4)).toBe(0);
    expect(clampScroll(1, 5, 3)).toBe(0);
  });
});

describe('the pinned block', () => {
  it('prefers the unanswered question to the publish card', () => {
    const a = agent('a', {
      state: 'AWAITING_APPROVAL',
      changedFiles: ['x'],
      pending: [{ requestId: 'r', kind: 'ask', text: 'q', options: ['one', 'two'] }],
    });
    expect(pinnedFor(a)).toMatchObject({ kind: 'question', options: ['one', 'two'] });
  });

  it('explains an orphan instead of leaving the pane blank, whatever kind it is', () => {
    expect(pinnedFor(agent('a', { state: 'ORPHANED' }))).toMatchObject({ kind: 'notice' });
    expect(pinnedFor(agent('a', { kind: 'orchestrator', state: 'ORPHANED' }))).toMatchObject({
      kind: 'notice',
    });
  });

  it('says a finished orchestrator produced a proposal, not that it changed nothing', () => {
    const worker = pinnedFor(agent('a', { state: 'COMPLETED' }));
    const planner = pinnedFor(agent('a', { kind: 'orchestrator', state: 'COMPLETED' }));
    expect(worker).toMatchObject({ kind: 'notice' });
    expect(planner).toMatchObject({ kind: 'notice' });
    expect(worker).not.toEqual(planner);
  });

  it('says nothing when there is nothing to say', () => {
    expect(pinnedFor(agent('a'))).toEqual({ kind: 'none' });
  });
});

describe('the input line', () => {
  it('inserts a paste as one chunk and flattens its newlines', () => {
    const r = applyKey(EMPTY_DRAFT, 'two\nlines', {});
    expect(r).toEqual({ kind: 'draft', draft: { value: 'two lines', cursor: 9 } });
  });

  it('rubs out behind the cursor whichever key the terminal sent', () => {
    const draft = { value: 'abc', cursor: 3 };
    expect(applyKey(draft, '', { backspace: true })).toMatchObject({
      draft: { value: 'ab', cursor: 2 },
    });
    expect(applyKey(draft, '', { delete: true })).toMatchObject({
      draft: { value: 'ab', cursor: 2 },
    });
  });

  it('treats enter on an empty line as a cancel, so it cannot send nothing', () => {
    expect(applyKey({ value: '   ', cursor: 3 }, '', { return: true })).toEqual({ kind: 'cancel' });
    expect(applyKey({ value: 'hi', cursor: 2 }, '', { return: true })).toEqual({
      kind: 'submit',
      value: 'hi',
    });
  });

  it('does not let a navigation key leak into the text', () => {
    for (const key of [{ tab: true }, { upArrow: true }, { downArrow: true }]) {
      expect(applyKey(EMPTY_DRAFT, '', key)).toEqual({ kind: 'ignore' });
    }
  });
});

describe('theme resolution', () => {
  it('guesses toward dark, because a wrong light guess is unreadable', () => {
    expect(detectTheme({})).toBe('dark');
    expect(detectTheme({ COLORFGBG: 'nonsense' })).toBe('dark');
    expect(detectTheme({ COLORFGBG: '15;0' })).toBe('dark');
    expect(detectTheme({ COLORFGBG: '0;15' })).toBe('light');
    expect(detectTheme({ COLORFGBG: '0;7' })).toBe('light');
  });

  it('lets the environment override a stored choice, for checking the other one once', () => {
    expect(resolveTheme({ theme: 'dark' }, { PIED_TUI_THEME: 'light' })).toBe('light');
    expect(resolveTheme({ theme: 'light' }, {})).toBe('light');
    expect(resolveTheme({ theme: 'auto' }, { COLORFGBG: '0;15' })).toBe('light');
  });
});
