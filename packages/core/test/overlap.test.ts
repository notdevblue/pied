import { describe, expect, it } from 'vitest';
import { findStaleAgents, intersects } from '../src/publish/overlap.js';
import type { AgentRecord } from '../src/projection.js';
import type { AgentState, TaskSpec } from '@pied/shared';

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
});
