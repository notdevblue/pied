import { describe, expect, it } from 'vitest';
import { buildGuardPolicy, evaluateCommand, evaluateWrite, isPathInside } from '../src/publish/guard.js';

/**
 * The guard is the piece most likely to be quietly weakened by a refactor, and
 * the failure is silent — a publish that should have been blocked just goes out.
 * These cases are the ones a naive tool-name deny list gets wrong.
 */
describe('publish guard', () => {
  const policy = buildGuardPolicy('/work/agent-1');

  const denied = [
    'git push',
    'git push origin main',
    'cd sub && git push',
    'cd sub; git push',
    'true || git push',
    'git -C .. push',
    'git   push   --force',
    'p4  submit',
    'p4 submit -c 12345',
    'p4 shelve -c 12345',
    'GIT_SSH_COMMAND=x git push',
    'gh pr create --fill',
    'gh release create v1',
    'npm publish',
    'cargo publish',
    'GIT_PUSH=1 git push',
  ];

  for (const command of denied) {
    it(`denies: ${command}`, () => {
      const verdict = evaluateCommand(command, policy);
      expect(verdict.denied, command).toBe(true);
      expect(verdict.pattern).toBeTruthy();
      // The model gets told why, so it reports instead of trying variations.
      expect(verdict.reason).toContain('approval');
    });
  }

  const allowed = [
    'git status',
    'git add -A',
    'git commit -m "wip"',
    'git log --oneline',
    'npm test',
    'p4 opened',
    'p4 sync',
    'dotnet build',
    'echo pushing is fun',
  ];

  for (const command of allowed) {
    it(`allows: ${command}`, () => {
      expect(evaluateCommand(command, policy).denied, command).toBe(false);
    });
  }

  it('keeps checking after a malformed user pattern', () => {
    const broken = { ...policy, deniedCommandPatterns: ['(unclosed', ...policy.deniedCommandPatterns] };
    expect(evaluateCommand('git push', broken).denied).toBe(true);
  });
});

describe('workspace confinement', () => {
  const policy = buildGuardPolicy('/work/agent-1');

  it('allows paths inside the workspace', () => {
    expect(evaluateWrite('/work/agent-1/src/a.ts', policy).denied).toBe(false);
    expect(evaluateWrite('src/a.ts', policy).denied).toBe(false);
  });

  it('denies traversal out of the workspace', () => {
    expect(evaluateWrite('/work/agent-2/src/a.ts', policy).denied).toBe(true);
    expect(evaluateWrite('../agent-2/a.ts', policy).denied).toBe(true);
  });

  it('does not treat a sibling with a shared prefix as inside', () => {
    // /work/agent-10 starts with /work/agent-1 as a string but is a different dir.
    expect(isPathInside('/work/agent-1', '/work/agent-10/a.ts')).toBe(false);
  });
});
