import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/eventlog.js';
import { replay } from '../src/projection.js';
import type { TaskSpec } from '@pied/shared';

const TASK: TaskSpec = {
  taskId: 't1',
  title: 'fix the thing',
  instruction: 'fix it',
  provider: 'fake',
};

function fixedClock(): () => Date {
  let n = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++));
}

describe('event log', () => {
  it('assigns increasing sequence numbers and preserves order', () => {
    const log = new EventLog({ file: ':memory:', clock: fixedClock() });
    const a = log.append({ type: 'daemon.started', version: '0.1.0' });
    const b = log.append({ type: 'plan.proposed', planId: 'p1', origin: 'cli', tasks: [TASK] });
    expect(b.seq).toBeGreaterThan(a.seq);
    expect(log.read(0).map((e) => e.seq)).toEqual([a.seq, b.seq]);
    expect(log.lastSeq()).toBe(b.seq);
    log.close();
  });

  it('replays to the same state as the live fold', () => {
    // This is the guarantee behind "attach a browser later and see everything":
    // reading history must land in the same place as having watched it happen.
    const log = new EventLog({ file: ':memory:', clock: fixedClock() });
    log.append({ type: 'plan.proposed', planId: 'p1', origin: 'cli', tasks: [TASK] });
    log.append({ type: 'plan.approved', planId: 'p1', origin: 'cli' });
    log.append({ type: 'agent.created', agentId: 'a1', planId: 'p1', spec: TASK });
    log.append({ type: 'agent.state', agentId: 'a1', from: 'PLAN_PROPOSED', to: 'PROVISIONING' });
    log.append({ type: 'agent.state', agentId: 'a1', from: 'PROVISIONING', to: 'RUNNING' });
    log.append({ type: 'agent.session', agentId: 'a1', providerSessionId: 'sess-9' });
    log.append({ type: 'agent.ask', agentId: 'a1', requestId: 'r1', question: 'name?' });

    const first = replay(log.read(0));
    const second = replay(log.read(0));

    expect(first.agents.get('a1')?.state).toBe('RUNNING');
    expect(first.agents.get('a1')?.providerSessionId).toBe('sess-9');
    expect(first.agents.get('a1')?.pending).toHaveLength(1);
    expect(JSON.stringify([...second.agents])).toEqual(JSON.stringify([...first.agents]));
    log.close();
  });

  it('clears a pending request once it is answered', () => {
    const log = new EventLog({ file: ':memory:', clock: fixedClock() });
    log.append({ type: 'agent.created', agentId: 'a1', planId: 'p1', spec: TASK });
    log.append({ type: 'agent.ask', agentId: 'a1', requestId: 'r1', question: 'name?' });
    log.append({
      type: 'agent.responded',
      agentId: 'a1',
      requestId: 'r1',
      origin: 'web',
      response: { type: 'answer', text: 'frobnicate' },
    });
    expect(replay(log.read(0)).agents.get('a1')?.pending).toHaveLength(0);
    log.close();
  });

  it('fans out to subscribers and survives one that throws', () => {
    const log = new EventLog({ file: ':memory:', clock: fixedClock() });
    const seen: number[] = [];
    log.subscribe(() => {
      throw new Error('a broken UI socket must not roll back a durable write');
    });
    log.subscribe((s) => seen.push(s.seq));

    const stored = log.append({ type: 'daemon.started', version: '0.1.0' });
    expect(seen).toEqual([stored.seq]);
    expect(log.read(0)).toHaveLength(1);
    log.close();
  });

  it('reads only events after the given sequence', () => {
    const log = new EventLog({ file: ':memory:', clock: fixedClock() });
    const a = log.append({ type: 'daemon.started', version: '0.1.0' });
    log.append({ type: 'daemon.started', version: '0.1.0' });
    expect(log.read(a.seq)).toHaveLength(1);
    log.close();
  });
});
