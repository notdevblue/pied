import type { AgentSnapshot, AgentState, DomainEvent, StoredEvent } from '@pied/shared';
import { describe, expect, it } from 'vitest';
import {
  activeAgents,
  eventsForAgent,
  renderConfigOrigin,
  renderNotInEffect,
  renderStatus,
  renderStopped,
} from '../src/output.js';

/**
 * The two sentences that stop `pied config` from reporting a false completion.
 *
 * `pied config set workspace.setup "npm ci"` wrote the file, the daemon kept the
 * snapshot it booted with, and both `set` and `get` answered from the file — so
 * five workspaces were provisioned with no dependencies while every command
 * agreed the setting was in place. These are pure so the wording can be pinned:
 * it is the whole feature.
 */

describe('reporting where a value came from', () => {
  const files = { project: '/p/pied.config.json', machine: '/home/.pied/config.json' };

  it('says no file names a default, rather than printing it like a setting', () => {
    const note = renderConfigOrigin('plugins.gitlab.remote', 'default', files);
    expect(note).toContain('built-in default');
    expect(note).toContain('no config file names it');
  });

  it('names the file for each layer, so the machine layer is not mistaken for the project', () => {
    expect(renderConfigOrigin('logLevel', 'project', files)).toContain(files.project);
    const machine = renderConfigOrigin('defaultModel', 'machine', files);
    expect(machine).toContain(files.machine);
    expect(machine).toContain('this project does not override it');
  });

  it('admits it cannot tell when a layer would not parse', () => {
    // Never a layer name here: a file caught mid-write has fallen through
    // entirely, and guessing would be the same lie the staleness check exists to
    // catch, moved one step along.
    const note = renderConfigOrigin('logLevel', 'unknown', files);
    expect(note).toContain('cannot be established');
    expect(note).not.toContain(files.project);
  });
});

describe('reporting that a value is not in effect', () => {
  it('separates written from honoured, and says how to close the gap', () => {
    const note = renderNotInEffect(['workspace.setup'], {
      staleConfigKeys: ['workspace.setup'],
      port: 4517,
      startedAt: '2026-08-11T00:00:00.000Z',
    });
    expect(note).toContain('not in effect');
    expect(note).toContain('port 4517');
    expect(note).toContain('2026-08-11T00:00:00.000Z');
    // A fix has to be a command that changes something; prose would leave an
    // unattended loop with nowhere to go.
    expect(note).toContain('pied stop');
  });

  it('reads for a process that could not say where it is', () => {
    // `pied mcp` is an engine with no daemon: it goes stale the same way and
    // knows neither a port nor, from outside, a start time.
    const note = renderNotInEffect(['a', 'b'], { staleConfigKeys: ['a', 'b'] });
    expect(note).not.toContain('port');
    expect(note).not.toMatch(/started 2/);
    expect(note).toContain('a, b are not part of it');
  });
});

describe('reporting what a stop cost', () => {
  it('says the workspaces survived, which is the part a user would fear for', () => {
    const out = renderStopped(
      [{ agentId: 'ag-1', title: 'fix the parser', state: 'RUNNING' }],
      4517,
    );
    expect(out).toContain('ag-1');
    expect(out).toContain('fix the parser');
    expect(out).toContain('lost the turn');
    expect(out).toContain('still held');
    // Not "everything is ORPHANED", which was the old doctor prose and is only
    // true where the provider cannot resume.
    expect(out).toContain('re-attaches');
  });

  it('says nothing about lost turns when there were none', () => {
    const out = renderStopped([], 4519);
    expect(out).toContain('4519');
    expect(out).not.toContain('lost the turn');
    expect(out).toContain('configuration on disk');
  });
});

function agent(
  agentId: string,
  state: AgentState,
  extra: Partial<AgentSnapshot> = {},
): AgentSnapshot {
  return {
    agentId,
    planId: 'p1',
    spec: { taskId: agentId, title: agentId, instruction: 'x', provider: 'fake' },
    kind: 'worker',
    state,
    changedFiles: [],
    pending: [],
    queued: [],
    ...extra,
  };
}

/**
 * Monitoring five agents while the ones already discarded stay on the list means
 * filtering the real signal out by hand — which is what a script had to do.
 */
describe('showing the agents that are still going', () => {
  it('hides what is finished and holds nothing', () => {
    const shown = activeAgents([
      agent('a', 'RUNNING'),
      agent('b', 'DISCARDED'),
      agent('c', 'PUBLISHED'),
      agent('d', 'COMPLETED'),
    ]);
    expect(shown.map((a) => a.agentId)).toEqual(['a']);
  });

  it('keeps FAILED, which is terminal and is the signal, not the residue', () => {
    // The tempting reuse is `TERMINAL_STATES`, and it is the wrong list: a FAILED
    // agent may still hold a workspace lease and the only way out of it is a
    // person deciding.
    expect(activeAgents([agent('a', 'FAILED')]).map((a) => a.agentId)).toEqual(['a']);
  });

  it('keeps ORPHANED and PARKED, which hold leases, and IDLE, which holds a session', () => {
    // IDLE reads as residue and is not: it is the conversation the next `pied plan`
    // continues rather than replaces.
    const states: AgentState[] = ['ORPHANED', 'PARKED', 'IDLE', 'AWAITING_APPROVAL'];
    expect(activeAgents(states.map((s) => agent(s, s)))).toHaveLength(4);
  });

  it('says how many it left out, so a shorter list is not mistaken for less work', () => {
    const out = renderStatus(
      { agents: [agent('a', 'RUNNING')], plans: [], approvals: [], capacity: null },
      2,
    );
    expect(out).toContain('2 finished agent(s) hidden');
    expect(out).toContain('pied status --all');
  });

  it('reads correctly when everything is finished', () => {
    const out = renderStatus({ agents: [], plans: [], approvals: [], capacity: null }, 3);
    expect(out).toContain('no active agents');
    expect(out).toContain('3 finished agent(s) hidden');
    // "no agents" would be a lie about a project with three of them.
    expect(out).not.toMatch(/^no agents$/m);
  });

  it('says "no agents" when there really are none', () => {
    const out = renderStatus({ agents: [], plans: [], approvals: [], capacity: null });
    expect(out).toContain('no agents');
    expect(out).not.toContain('hidden');
  });
});

/**
 * What the screen says at the one irreversible moment.
 *
 * Five agents were approved in a row from this view, two of them coupled through
 * a function's contract with no file in common, and the view said nothing: the
 * cheap staleness test found no overlap and the CLI gate did not print a verdict
 * at all. So both facts are here now — what was proven, and what it was proven
 * against — and the second one is the one no diff in front of a reader shows.
 */
describe('the publish gate in the terminal', () => {
  const gate = (extra: Partial<AgentSnapshot>) =>
    renderStatus(
      { agents: [agent('a2', 'AWAITING_APPROVAL', extra)], plans: [], approvals: [], capacity: null },
    );

  it('tells a passing check apart from one nobody ran', () => {
    expect(gate({ validation: { ok: true, command: 'npm test' } })).toContain('verified: npm test');
    expect(gate({})).toContain('unproven');
    expect(gate({ validation: { ok: false, command: 'npm test' } })).toContain('DID NOT PASS');
  });

  it('qualifies a pass with what landed after it, and names the lever', () => {
    const out = gate({
      validation: { ok: true, command: 'npm test' },
      staleBasis: { publishedBy: ['a1'], synced: 0 },
    });
    expect(out).toContain('verified: npm test passed');
    expect(out).toContain('1 publish(es) landed after that check ran (a1)');
    expect(out).toContain('no sync and no re-run since');
    // A caveat with no command next to it is a nag.
    expect(out).toContain('pied rebase a2');
  });

  it('claims an order and never that a tree contains anything', () => {
    // The `#rebase` path that syncs and finds no session to re-validate with. It
    // also has to read truthfully under `vcs-git`, where a publish is a branch
    // somebody still merges and the sync brought none of it in.
    const out = gate({
      validation: { ok: true, command: 'npm test' },
      staleBasis: { publishedBy: ['a1', 'a3'], synced: 2 },
    });
    expect(out).toContain('synced since, and nothing has been run on it after that');
    expect(out).not.toMatch(/workspace has|in this workspace/);
  });

  it('says nothing extra in the ordinary case', () => {
    const out = gate({ validation: { ok: true, command: 'npm test' } });
    expect(out).not.toContain('landed after');
    expect(out).not.toContain('pied rebase');
  });
});

describe('reading one agent out of the log', () => {
  const stored = (seq: number, event: DomainEvent): StoredEvent<DomainEvent> => ({
    seq,
    at: '2026-08-11T00:00:00.000Z',
    event,
  });

  it('keeps every event that names the agent and nothing else', () => {
    const events = [
      stored(1, { type: 'daemon.started', version: '0.1.0' }),
      stored(2, { type: 'agent.output', agentId: 'a', stream: 'text', text: 'hi' }),
      stored(3, { type: 'agent.output', agentId: 'b', stream: 'text', text: 'no' }),
      stored(4, { type: 'agent.state', agentId: 'a', from: 'RUNNING', to: 'COMPLETED' }),
    ];
    expect(eventsForAgent(events, 'a').map((e) => e.seq)).toEqual([2, 4]);
    // Events that name no agent are not one agent's story either.
    expect(eventsForAgent(events, 'a').some((e) => e.event.type === 'daemon.started')).toBe(false);
  });

  it('is empty for an id nothing mentions, rather than matching loosely', () => {
    const events = [stored(1, { type: 'agent.output', agentId: 'abc', stream: 'text', text: 'x' })];
    expect(eventsForAgent(events, 'ab')).toEqual([]);
  });
});
