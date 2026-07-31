import { describe, expect, it } from 'vitest';
import { checkAuth, parseAuth } from '../src/auth.js';

/**
 * Reading `claude auth status`.
 *
 * The rule that matters is what counts as signed out. A session started without
 * credentials does not fail — it waits, so the agent sat in RUNNING with no
 * output indefinitely. But refusing on anything short of a definite answer
 * would turn an older CLI into a wall, so only `loggedIn: false` blocks.
 */

describe('reading the status', () => {
  it('takes a signed-in answer and keeps the account for the report', () => {
    expect(parseAuth('{"loggedIn":true,"email":"a@b.c","authMethod":"claude.ai"}')).toEqual({
      kind: 'in',
      account: 'a@b.c',
    });
    expect(parseAuth('{"loggedIn":true,"authMethod":"apiKey"}')).toEqual({
      kind: 'in',
      account: 'apiKey',
    });
  });

  it('treats only an explicit false as signed out', () => {
    expect(parseAuth('{"loggedIn":false}')).toEqual({ kind: 'out' });
  });

  it('says it does not know rather than guessing', () => {
    // An older CLI, or one whose output changed shape. Being unable to check is
    // not evidence of a problem.
    expect(parseAuth('not json').kind).toBe('unknown');
    expect(parseAuth('{"something":"else"}').kind).toBe('unknown');
    expect(parseAuth('{}').kind).toBe('unknown');
  });
});

describe('running it', () => {
  it('reports unknown when the command answers with nothing', async () => {
    expect((await checkAuth(async () => undefined)).kind).toBe('unknown');
  });

  it('passes the output through', async () => {
    expect(await checkAuth(async () => '{"loggedIn":false}')).toEqual({ kind: 'out' });
  });
});
