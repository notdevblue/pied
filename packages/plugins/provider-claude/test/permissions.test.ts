import { describe, expect, it } from 'vitest';
import { decide } from '../src/permissions.js';

/**
 * `updatedInput` is the input the tool runs with, not a patch over the original.
 *
 * Approving with `{}` used to mean "run Bash with no command", which threw
 * inside the SDK and came back to the model as the command's own output — so it
 * kept retrying different spellings of a command that was never the problem.
 * Nothing caught it because tool results were not recorded, and every Bash
 * exercised in testing until then was one the guard denied before execution.
 */
describe('turning a user decision into an SDK permission result', () => {
  const bash = { input: { command: 'npm run typecheck', description: 'verify' } };

  it('hands an approved tool back the input it approved', () => {
    expect(decide(bash, { type: 'approve' })).toEqual({
      behavior: 'allow',
      updatedInput: bash.input,
    });
  });

  it('never approves with an empty input', () => {
    const d = decide(bash, { type: 'approve' });
    expect(d.behavior).toBe('allow');
    expect(Object.keys((d as { updatedInput: object }).updatedInput).length).toBeGreaterThan(0);
  });

  it('carries a denial reason the model can act on', () => {
    expect(decide(bash, { type: 'deny', message: 'not now' })).toEqual({
      behavior: 'deny',
      message: 'not now',
    });
  });

  it('keys an answer by the question, inside the original input', () => {
    const ask = {
      input: { questions: [{ question: 'Which wording?', header: 'Wording' }] },
      question: 'Which wording?',
    };
    expect(decide(ask, { type: 'answer', text: 'the short one' })).toEqual({
      behavior: 'allow',
      updatedInput: { ...ask.input, answers: { 'Which wording?': 'the short one' } },
    });
  });
});
