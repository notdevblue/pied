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
    // It names the check and says who runs it. Telling the agent to run the
    // whole suite itself is what it used to say, and with several agents that
    // is several concurrent suites — slow enough to fail for reasons none of
    // them caused. The core runs it once, serialised.
    expect(text).toMatch(/Pied runs it for you/i);
    expect(text).toMatch(/rather than the lot/i);
  });

  it('keeps the user’s words first and adds nothing else without a reason to', () => {
    const text = workerTask(BASE);
    expect(text.startsWith(BASE.instruction)).toBe(true);
    expect(text).not.toMatch(/Pied runs it for you/i);
  });

  /**
   * Two hedges, one cost.
   *
   * Workers wrapped commands as `cd "<workspace>" && …` and appended `2>&1`.
   * Both are redundant — the cwd is the workspace, and the Bash tool returns
   * stderr either way — and both make a command chained or redirected, which
   * `agent.autoAllow` never accepts. Between them they were enough to stop a
   * standing permission from firing once across a real run.
   */
  it('tells the worker what it does not have to hedge against', () => {
    for (const spec of [BASE, { ...BASE, validateCommand: 'npm test' }]) {
      const text = workerTask(spec);
      expect(text).toMatch(/already running inside your own workspace/i);
      expect(text).toMatch(/2>&1/);
    }
  });
});
