import { describe, expect, it } from 'vitest';
import { findStaleAgents, intersects } from '../src/publish/overlap.js';
import type { AgentRecord } from '../src/projection.js';
import { AGENT_STATES, canTransition, type AgentState, type TaskSpec } from '@pied/shared';

const SPEC: TaskSpec = { taskId: 't', title: 't', instruction: 'i', provider: 'fake' };

function agent(agentId: string, state: AgentState, changedFiles: string[]): AgentRecord {
  return {
    agentId,
    planId: 'p',
    spec: SPEC,
    state,
    workspaceReleased: false,
    changedFiles,
    pending: [],
  };
}

describe('overlap detection', () => {
  it('matches paths regardless of separator or leading ./', () => {
    // The same file can arrive as a git path, a p4 path, or a Windows path.
    expect(intersects(['src/a.ts'], ['src\\a.ts'])).toEqual(['src\\a.ts']);
    expect(intersects(['src/a.ts'], ['./src/a.ts'])).toEqual(['./src/a.ts']);
    expect(intersects(['src/a.ts'], ['src/b.ts'])).toEqual([]);
  });

  it('flags agents that touched a file the publish just landed', () => {
    const stale = findStaleAgents('a1', ['src/a.ts', 'src/b.ts'], [
      agent('a1', 'PUBLISHED', ['src/a.ts']),
      agent('a2', 'READY_FOR_REVIEW', ['src/a.ts', 'src/c.ts']),
      agent('a3', 'RUNNING', ['src/z.ts']),
    ]);
    expect(stale.map((s) => s.agentId)).toEqual(['a2']);
    expect(stale[0]?.files).toEqual(['src/a.ts']);
  });

  it('never flags the agent that just published', () => {
    const stale = findStaleAgents('a1', ['src/a.ts'], [agent('a1', 'PUBLISHED', ['src/a.ts'])]);
    expect(stale).toEqual([]);
  });

  it('ignores agents that are done or thrown away', () => {
    // A published or discarded agent has nothing left to rebase.
    const stale = findStaleAgents('a1', ['src/a.ts'], [
      agent('a2', 'PUBLISHED', ['src/a.ts']),
      agent('a3', 'DISCARDED', ['src/a.ts']),
      agent('a4', 'FAILED', ['src/a.ts']),
    ]);
    expect(stale).toEqual([]);
  });

  it('flags an orphan, because its workspace is still live and still stale', () => {
    const stale = findStaleAgents('a1', ['src/a.ts'], [agent('a2', 'ORPHANED', ['src/a.ts'])]);
    expect(stale.map((s) => s.agentId)).toEqual(['a2']);
  });

  it('flags an agent already waiting for its own approval', () => {
    // This is the case the plain "decide a submit order" framing misses: a2 was
    // reviewed and approved-pending against a tree that no longer exists.
    const stale = findStaleAgents('a1', ['src/a.ts'], [
      agent('a2', 'AWAITING_APPROVAL', ['src/a.ts']),
    ]);
    expect(stale.map((s) => s.agentId)).toEqual(['a2']);
  });

  /**
   * The invariant, and the reason it is written as a sweep.
   *
   * `#safeTransition` tolerates an illegal transition by skipping it, and
   * `approvePublish` then calls `#rebase` regardless — so every agent named here
   * whose state cannot legally reach NEEDS_REBASE had its tree rewritten with
   * nothing in the log saying so. Four of the six `STALE_ABLE` states were in that
   * position, which is why one state's test would not have caught it: the defect
   * is a disagreement between two lists, so the test has to be over the lists.
   */
  it('never names an agent the state machine would refuse to move', () => {
    const everyone = AGENT_STATES.map((state, i) => agent(`a${i}`, state, ['src/a.ts']));
    const stale = findStaleAgents('nobody', ['src/a.ts'], everyone);

    for (const s of stale) {
      const state = everyone.find((a) => a.agentId === s.agentId)!.state;
      expect(canTransition(state, 'NEEDS_REBASE'), `${state} cannot reach NEEDS_REBASE`).toBe(true);
    }
    // Otherwise this passes by finding nothing, which is how a net like this
    // quietly stops being one.
    expect(stale.length).toBeGreaterThan(0);
  });

  it('leaves an agent whose session is mid-turn alone', () => {
    // RUNNING, BLOCKED_ON_USER and REVALIDATING all still mean to publish, so the
    // projection records the moved base against them — but a sync under a live
    // session is a rebase mid-edit, and the turn ends in its own validation
    // anyway. What they are behind reaches a person on the approval card.
    const stale = findStaleAgents('a1', ['src/a.ts'], [
      agent('a2', 'RUNNING', ['src/a.ts']),
      agent('a3', 'BLOCKED_ON_USER', ['src/a.ts']),
      agent('a4', 'REVALIDATING', ['src/a.ts']),
    ]);
    expect(stale).toEqual([]);
  });
});
