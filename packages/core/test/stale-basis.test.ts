import { describe, expect, it } from 'vitest';
import { replay, toAgentSnapshot } from '../src/projection.js';
import { findStaleAgents } from '../src/publish/overlap.js';
import type { AgentState, DomainEvent, StoredEvent, TaskSpec } from '@pied/shared';

/**
 * The fold behind "this was never proven against what is published".
 *
 * `findStaleAgents` answers a narrower question — will the merge collide — and the
 * case that motivated this one has nothing to collide: a function lost its
 * fallback in one file while its caller was rewritten to depend on that fallback
 * in another. Both checks passed on their own base and both reached approval
 * looking verified. These tests pin the two ways of getting the clearing rule
 * wrong, because each of them puts that same false claim back on the screen.
 */

const SPEC: TaskSpec = {
  taskId: 't',
  title: 't',
  instruction: 'i',
  provider: 'fake',
  validateCommand: 'npm test',
};

function log(...events: readonly DomainEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ seq: i + 1, at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`, event }));
}

function created(agentId: string): DomainEvent {
  return { type: 'agent.created', agentId, planId: 'p', spec: SPEC };
}

/** `from` is not checked on replay, so one hop is enough to place an agent. */
function state(agentId: string, to: AgentState): DomainEvent {
  return { type: 'agent.state', agentId, from: 'RUNNING', to };
}

function published(agentId: string): DomainEvent {
  return { type: 'publish.completed', agentId, ok: true, detail: 'pushed' };
}

function synced(agentId: string, conflicts?: readonly string[]): DomainEvent {
  return {
    type: 'workspace.synced',
    agentId,
    workspaceId: 'w',
    ...(conflicts === undefined ? {} : { conflicts }),
  };
}

function checked(agentId: string, phase: 'ok' | 'failed' = 'ok'): DomainEvent {
  return { type: 'agent.validated', agentId, command: 'npm test', phase };
}

function basisOf(events: readonly StoredEvent[], agentId: string) {
  return replay(events).agents.get(agentId)?.staleBasis;
}

describe('stale basis', () => {
  it('records a landed publish against every other unpublished agent, overlap or not', () => {
    const events = log(
      created('a1'),
      created('a2'),
      created('a3'),
      state('a1', 'PUBLISHING'),
      state('a2', 'AWAITING_APPROVAL'),
      state('a3', 'RUNNING'),
      // Disjoint files on purpose — this is the pair `findStaleAgents` cannot see.
      { type: 'publish.requested', agentId: 'a1', changedFiles: ['server/settings.js'] },
      { type: 'publish.requested', agentId: 'a2', changedFiles: ['server/importer.js'] },
      published('a1'),
    );
    const world = replay(events);
    expect(basisOf(events, 'a2')).toEqual({ publishedBy: ['a1'], synced: 0 });
    expect(basisOf(events, 'a3')).toEqual({ publishedBy: ['a1'], synced: 0 });
    // The publisher never carries its own publish.
    expect(basisOf(events, 'a1')).toEqual({ publishedBy: [], synced: 0 });
    // And the cheap test really does stay silent about this pair, which is the
    // whole reason the fold exists.
    expect(
      findStaleAgents('a1', ['server/settings.js'], world.agents.values()),
    ).toEqual([]);
  });

  it('leaves finished agents alone', () => {
    const events = log(
      created('a1'),
      created('a2'),
      created('a3'),
      state('a2', 'PUBLISHED'),
      state('a3', 'DISCARDED'),
      published('a1'),
    );
    expect(basisOf(events, 'a2')?.publishedBy).toEqual([]);
    expect(basisOf(events, 'a3')?.publishedBy).toEqual([]);
  });

  it('records nothing when the push did not land', () => {
    const events = log(
      created('a1'),
      created('a2'),
      state('a2', 'AWAITING_APPROVAL'),
      { type: 'publish.completed', agentId: 'a1', ok: false, detail: 'rejected' },
    );
    expect(basisOf(events, 'a2')?.publishedBy).toEqual([]);
  });

  it('does not clear on a sync alone', () => {
    // `#rebase` has a path that syncs and then finds no live session to
    // re-validate with. The tree is on the base and nothing has been run on it,
    // which is precisely the state a surface must not draw as verified.
    const events = log(
      created('a1'),
      created('a2'),
      state('a2', 'AWAITING_APPROVAL'),
      published('a1'),
      synced('a2'),
    );
    expect(basisOf(events, 'a2')).toEqual({ publishedBy: ['a1'], synced: 1 });
  });

  it('does not clear on a check that ran in an unsynced tree', () => {
    // `pied validate a2` with a2 still on the old base. It passes, and it has
    // proven nothing about the publish it would be clearing.
    const events = log(
      created('a1'),
      created('a2'),
      state('a2', 'AWAITING_APPROVAL'),
      published('a1'),
      checked('a2'),
    );
    expect(basisOf(events, 'a2')).toEqual({ publishedBy: ['a1'], synced: 0 });
  });

  it('clears on a check that ran after the sync', () => {
    const events = log(
      created('a1'),
      created('a2'),
      state('a2', 'AWAITING_APPROVAL'),
      published('a1'),
      synced('a2'),
      checked('a2'),
    );
    expect(basisOf(events, 'a2')).toEqual({ publishedBy: [], synced: 0 });
  });

  it('keeps a publish that landed between the sync and the check', () => {
    // The one case a single flag gets wrong: a2's tree contains a1 and its check
    // covers a1, and a3 landed in between. Dropping the lot here is how a fan-out
    // of five ends up claiming more than any check demonstrated.
    const events = log(
      created('a1'),
      created('a2'),
      created('a3'),
      state('a2', 'AWAITING_APPROVAL'),
      published('a1'),
      synced('a2'),
      published('a3'),
      checked('a2'),
    );
    expect(basisOf(events, 'a2')).toEqual({ publishedBy: ['a3'], synced: 0 });
  });

  it('does not count a merge that stopped at a conflict as synced', () => {
    const events = log(
      created('a1'),
      created('a2'),
      state('a2', 'AWAITING_APPROVAL'),
      published('a1'),
      synced('a2', ['server/settings.js']),
      checked('a2'),
    );
    expect(basisOf(events, 'a2')).toEqual({ publishedBy: ['a1'], synced: 0 });
  });

  it('does not clear on a failing check', () => {
    const events = log(
      created('a1'),
      created('a2'),
      state('a2', 'AWAITING_APPROVAL'),
      published('a1'),
      synced('a2'),
      checked('a2', 'failed'),
    );
    expect(basisOf(events, 'a2')).toEqual({ publishedBy: ['a1'], synced: 1 });
  });

  it('is absent from the snapshot when nothing has landed', () => {
    // The ordinary case, and the one that must print nothing at all: a field that
    // is always present makes every surface decide what an empty one means.
    const quiet = replay(log(created('a1'))).agents.get('a1');
    expect(toAgentSnapshot(quiet!).staleBasis).toBeUndefined();

    const events = log(
      created('a1'),
      created('a2'),
      state('a2', 'AWAITING_APPROVAL'),
      published('a1'),
    );
    const behind = replay(events).agents.get('a2');
    expect(toAgentSnapshot(behind!).staleBasis).toEqual({ publishedBy: ['a1'], synced: 0 });
  });
});
