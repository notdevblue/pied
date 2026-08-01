import { describe, expect, it } from 'vitest';
import { evaluateAutoAllow } from '../src/autoallow.js';
import { buildGuardPolicy } from '../src/publish/guard.js';

/**
 * Standing permission, and the two things that must never follow from it.
 *
 * A pattern is a promise the operator made about a *command*, and the whole
 * risk is that a promise about `npm run test` gets kept for
 * `npm run test && git push`. The chaining test and the guard test below are
 * the feature; everything else is ergonomics.
 */

const POLICY = buildGuardPolicy('/ws');
const ALLOW = ['npm run *', 'npm ci', 'git status', 'npx tsc --noEmit'];

function verdict(command: string, patterns: readonly string[] = ALLOW) {
  return evaluateAutoAllow('Bash', { command }, patterns, POLICY);
}

describe('what a pattern lets through', () => {
  it('allows the plain command it names, and reports which pattern fired', () => {
    expect(verdict('npm ci')).toEqual({ allowed: true, pattern: 'npm ci' });
    expect(verdict('npm run typecheck')).toEqual({ allowed: true, pattern: 'npm run *' });
    // Leading and trailing space is not a different command.
    expect(verdict('  npm ci  ').allowed).toBe(true);
  });

  it('anchors both ends, so a prefix is not a match', () => {
    expect(verdict('sudo npm ci').allowed).toBe(false);
    expect(verdict('npm cix').allowed).toBe(false);
  });

  it('does nothing at all when no patterns are configured', () => {
    expect(verdict('npm ci', [])).toEqual({ allowed: false });
  });
});

describe('what a pattern must never let through', () => {
  /**
   * The rule the whole feature rests on. `*` is a glob over a command that has
   * already been proven to contain no shell syntax — if the simple-command
   * check were removed, this single case would turn every `npm run *` into a
   * standing permission for anything at all.
   */
  it('refuses a chained command even when the prefix matches', () => {
    expect(verdict('npm run test && git push').allowed).toBe(false);
    expect(verdict('npm run test; rm -rf /').allowed).toBe(false);
    expect(verdict('npm run test | tee out').allowed).toBe(false);
    expect(verdict('npm run test & npm run lint').allowed).toBe(false);
  });

  it('refuses substitution, redirection, and quoting', () => {
    expect(verdict('npm run $(whoami)').allowed).toBe(false);
    expect(verdict('npm run `whoami`').allowed).toBe(false);
    // denyWritesOutsideWorkspace guards path arguments, not shell redirects.
    expect(verdict('npm run build > /etc/hosts').allowed).toBe(false);
    expect(verdict('npm run "test"').allowed).toBe(false);
    expect(verdict('npm run test\nrm -rf /').allowed).toBe(false);
  });

  /**
   * Config cannot out-vote the publish guard. Someone writing `git *` into
   * their allow list has not thereby turned off invariant 1.
   */
  it('refuses a guard-denied command however broad the pattern is', () => {
    expect(verdict('git push', ['*']).allowed).toBe(false);
    expect(verdict('git push origin main', ['git *']).allowed).toBe(false);
    expect(verdict('npm publish', ['npm *']).allowed).toBe(false);
    // The same broad pattern still works for what the guard permits.
    expect(verdict('git status', ['git *']).allowed).toBe(true);
  });

  /**
   * Auto-answering a question would put words in the user's mouth, which is a
   * different and worse thing than running a command they said they trust.
   */
  it('never applies to anything but Bash', () => {
    expect(evaluateAutoAllow('AskUserQuestion', { command: 'npm ci' }, ['*'], POLICY)).toEqual({
      allowed: false,
    });
    expect(evaluateAutoAllow('Write', { command: 'npm ci' }, ['*'], POLICY)).toEqual({
      allowed: false,
    });
  });

  it('refuses input that carries no command string', () => {
    expect(evaluateAutoAllow('Bash', {}, ['*'], POLICY).allowed).toBe(false);
    expect(evaluateAutoAllow('Bash', { command: '   ' }, ['*'], POLICY).allowed).toBe(false);
    expect(evaluateAutoAllow('Bash', null, ['*'], POLICY).allowed).toBe(false);
  });
});
