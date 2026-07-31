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

  it('leaves the instruction alone when there is nothing to validate with', () => {
    expect(workerTask(BASE)).toBe(BASE.instruction);
  });
});
