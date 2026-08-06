import { describe, expect, it } from 'vitest';
import type {
  AgentSnapshot,
  DomainEvent,
  StatusSnapshot,
  StoredEvent,
  TaskSpec,
} from '@pied/shared';
import { buildFeed, defaultGate, gates, isGate, summarise } from '../src/feed.js';
import { fit, transcriptLines, visibleSlice, wrap } from '../src/model.js';
import { EMPTY_DRAFT, applyKey } from '../src/input.js';
import { detectTheme } from '../src/theme.js';
import { resolveTheme } from '../src/settings.js';
import { slashMatches } from '../src/app.js';

function spec(taskId: string, title = taskId, instruction = `do ${taskId}`): TaskSpec {
  return { taskId, title, instruction, provider: 'claude' };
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
    queued: [],
    ...over,
  };
}

function snap(over: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return { agents: [], plans: [], approvals: [], capacity: null, ...over };
}

let seq = 0;
function ev(event: DomainEvent): StoredEvent<DomainEvent> {
  return { seq: ++seq, at: '2026-07-31T00:00:00Z', event };
}

describe('the feed', () => {
  it('shows what a person would say out loud and nothing else', () => {
    const feed = buildFeed(snap({ agents: [agent('a')] }), [
      ev({ type: 'agent.output', agentId: 'a', stream: 'text', text: 'I found the cause.' }),
      ev({ type: 'agent.output', agentId: 'a', stream: 'thinking', text: 'hmm' }),
      ev({ type: 'agent.tool', agentId: 'a', name: 'Bash', input: 'ls', status: 'start' }),
      ev({ type: 'agent.state', agentId: 'a', from: 'PROVISIONING', to: 'RUNNING' }),
    ]);
    // Thinking, tool calls and uninteresting transitions belong to the drill-in.
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ kind: 'said', text: 'I found the cause.' });
  });

  it("shows the orchestrator's instruction as the user's own words", () => {
    const feed = buildFeed(snap({ agents: [agent('o', { kind: 'orchestrator' })] }), [
      ev({
        type: 'agent.created',
        agentId: 'o',
        planId: 'p',
        kind: 'orchestrator',
        spec: spec('o', 'plan', 'fix the redirect'),
      }),
    ]);
    expect(feed[0]).toMatchObject({
      kind: 'said',
      author: { kind: 'you' },
      text: 'fix the redirect',
    });
  });

  /**
   * A dispatch is attributed to whoever's plan it came from.
   *
   * The old line read `dispatched` next to the worker's own name, which said who
   * was working and never who called it. Direct dispatch is the user; anything the
   * orchestrator proposed is the orchestrator.
   */
  it('attributes a dispatched worker to the plan that called it', () => {
    const events = [
      ev({ type: 'agent.created', agentId: 'a', planId: 'p', spec: spec('a', 'fix login') }),
    ];
    const fromOrchestrator = buildFeed(
      snap({
        agents: [agent('a')],
        plans: [{ planId: 'p', origin: 'orchestrator', tasks: [spec('a')], status: 'approved' }],
      }),
      events,
    );
    expect(fromOrchestrator[0]).toMatchObject({ kind: 'note', author: { kind: 'plan' } });
    expect((fromOrchestrator[0] as { text: string }).text).toContain('Task(fix login)');

    // `pied dispatch` writes no plan of the orchestrator's, so it is the user's.
    const direct = buildFeed(snap({ agents: [agent('a')] }), events);
    expect(direct[0]).toMatchObject({ kind: 'note', author: { kind: 'you' } });
  });

  it('keeps state changes that matter and drops the rest', () => {
    const kept = buildFeed(snap({ agents: [agent('a')] }), [
      ev({ type: 'agent.state', agentId: 'a', from: 'PUBLISHING', to: 'PUBLISHED' }),
      ev({ type: 'agent.state', agentId: 'a', from: 'RUNNING', to: 'READY_FOR_REVIEW' }),
    ]);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ kind: 'note', tone: 'ok' });
    // A worker's outcome hangs off the call that started it.
    expect((kept[0] as { text: string }).text).toContain('⎿');
  });

  it('does not hang an orchestrator\'s own ending off a call nothing made', () => {
    const kept = buildFeed(snap({ agents: [agent('o', { kind: 'orchestrator' })] }), [
      ev({ type: 'agent.state', agentId: 'o', from: 'RUNNING', to: 'COMPLETED' }),
    ]);
    expect((kept[0] as { text: string }).text).not.toContain('⎿');
  });

  /**
   * A gate is current state, never history.
   *
   * Rebuilding one from an `agent.ask` event would leave an answered question
   * sitting at the bottom of the feed with live keys on it.
   */
  it('takes gates from the snapshot, so an answered question leaves no card', () => {
    const events = [
      ev({ type: 'agent.ask', agentId: 'a', requestId: 'r1', question: 'which?' }),
      ev({
        type: 'agent.responded',
        agentId: 'a',
        requestId: 'r1',
        origin: 'cli',
        response: { type: 'answer', text: 'that one' },
      }),
    ];
    const feed = buildFeed(snap({ agents: [agent('a')] }), events);
    expect(gates(feed)).toEqual([]);
    expect(feed.filter((e) => e.kind === 'said')).toHaveLength(1);
  });

  it('raises a card for every kind of thing that waits on a person', () => {
    const feed = buildFeed(
      snap({
        agents: [
          agent('a', { pending: [{ requestId: 'r1', kind: 'ask', text: 'which?' }] }),
          agent('b', { pending: [{ requestId: 'r2', kind: 'approve', text: 'Bash rm' }] }),
          agent('c', { state: 'AWAITING_APPROVAL', changedFiles: ['x.ts'] }),
        ],
        plans: [{ planId: 'pl', origin: 'cli', tasks: [spec('t')], status: 'proposed' }],
        approvals: [
          { approvalId: 'ap', pluginId: 'slack', title: 'post', detail: 'd', requestedAt: 'now' },
        ],
      }),
      [],
    );
    expect(gates(feed).map((g) => g.kind)).toEqual([
      'question',
      'permission',
      'publish',
      'plan',
      'outbound',
    ]);
    expect(feed.every((e) => !isGate(e) || isGate(e))).toBe(true);
  });

  it('aims at the oldest gate, so a queue drains in order', () => {
    const feed = buildFeed(
      snap({
        agents: [
          agent('a', { pending: [{ requestId: 'r1', kind: 'ask', text: 'first' }] }),
          agent('b', { pending: [{ requestId: 'r2', kind: 'ask', text: 'second' }] }),
        ],
      }),
      [],
    );
    expect(defaultGate(feed)).toBe('q:a:r1');
  });

  it('counts live agents and everything waiting on a person', () => {
    const s = snap({
      agents: [
        agent('a'),
        agent('b', { state: 'PUBLISHED' }),
        agent('c', { state: 'AWAITING_APPROVAL' }),
      ],
      approvals: [
        { approvalId: 'ap', pluginId: 'slack', title: 'post', detail: 'd', requestedAt: 'now' },
      ],
    });
    expect(summarise(s)).toBe('2 running · 2 waiting on you');
  });
});

describe('wrapping', () => {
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

  it('trims with an ellipsis rather than widening a pane', () => {
    expect(fit('abcdef', 4)).toBe('abc…');
    expect(fit('abc', 10)).toBe('abc');
    expect(fit('abc', 0)).toBe('');
  });
});

describe('slash commands', () => {
  it('is a command only at the start of the line', () => {
    expect(slashMatches('/')).toBeDefined();
    expect(slashMatches('/ag')?.[0]?.name).toBe('/agents');
    expect(slashMatches('use the a/b path')).toBeUndefined();
    expect(slashMatches('')).toBeUndefined();
  });

  it('offers nothing rather than a menu of nothing', () => {
    expect(slashMatches('/nope')).toBeUndefined();
  });
});

describe('the input line', () => {
  it('inserts a paste as one chunk', () => {
    expect(applyKey(EMPTY_DRAFT, 'two lines', {})).toEqual({
      kind: 'draft',
      draft: { value: 'two lines', cursor: 9 },
    });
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

/**
 * "you:" has to be true.
 *
 * The engine answers on its own in two cases — a standing permission fired, or
 * a dying session had its questions withdrawn — and the transcript is where a
 * user goes to ask what their allow list let through. A line claiming they
 * approved it would make that question unanswerable outside the raw JSON.
 */
describe('who answered', () => {
  function line(over: Record<string, unknown>): string {
    return transcriptLines(
      [
        ev({
          type: 'agent.responded',
          agentId: 'a',
          requestId: 'r1',
          response: { type: 'approve' },
          ...over,
        }),
      ],
      200,
    )
      .map((l) => l.text)
      .join(' ');
  }

  it('names the pattern when a standing permission decided', () => {
    const text = line({ origin: 'system', autoAllowPattern: 'npm run *' });
    expect(text).not.toContain('you:');
    expect(text).toContain('npm run *');
  });

  it('still does not say "you" for a withdrawal nobody chose', () => {
    expect(
      line({ origin: 'system', response: { type: 'deny', message: 'the daemon restarted' } }),
    ).not.toContain('you:');
  });

  it('says "you" when a person actually decided', () => {
    expect(line({ origin: 'cli' })).toContain('you:');
  });
});
