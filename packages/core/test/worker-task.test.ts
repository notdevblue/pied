import { describe, expect, it } from 'vitest';
import { workerTask } from '../src/engine.js';
import type { TaskSpec } from '@pied/shared';

const BASE: TaskSpec = {
  taskId: 't1',
  title: 'fix it',
  instruction: 'Fix the off-by-one in parse().',
  provider: 'fake',
};

describe('what a worker is told', () => {
  it('carries the validate command into the first prompt', () => {
    // It used to reach the agent only after a rebase, so `--validate "npm test"`
    // meant something other than what the flag name says and agents finished
    // without ever running it.
    const text = workerTask({ ...BASE, validateCommand: 'npm test' });
    expect(text).toContain(BASE.instruction);
    expect(text).toContain('npm test');
    expect(text).toMatch(/before you report this done/i);
  });

  it('keeps the user’s words first and adds nothing else without a reason to', () => {
    const text = workerTask(BASE);
    expect(text.startsWith(BASE.instruction)).toBe(true);
    expect(text).not.toMatch(/before you report this done/i);
  });

  /**
   * Every observed worker wrapped its commands as `cd "<workspace>" && …`. The
   * `cd` is redundant, and it is not only noise: a chained command can never be
   * eligible for `agent.autoAllow`, so the hedge alone was enough to stop a
   * standing permission from ever firing.
   */
  it('tells the worker it is already standing in its workspace', () => {
    for (const spec of [BASE, { ...BASE, validateCommand: 'npm test' }]) {
      expect(workerTask(spec)).toMatch(/already running inside your own workspace/i);
    }
  });
});
