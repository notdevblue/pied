import { describe, expect, it } from 'vitest';
import { applyRules, type PermissionRules } from '../src/autoallow.js';
import { buildGuardPolicy } from '../src/publish/guard.js';

/**
 * Which permission requests a person still has to see.
 *
 * A pattern is a promise the operator made about a *command*, and the whole
 * risk is that a promise about `npm run test` gets kept for
 * `npm run test && git push`. The chaining case and the guard case below are
 * the feature; the ordering cases are what stop a later caller from reaching a
 * yes by a route that skipped a no.
 */

const POLICY = buildGuardPolicy('/ws');
const ALLOW = ['npm run *', 'npm ci', 'git status', 'npx tsc --noEmit'];

function rules(over: Partial<PermissionRules> = {}): PermissionRules {
  return { autoAllow: ALLOW, alwaysAsk: [], ...over };
}

function verdict(command: string, over: Partial<PermissionRules> = {}) {
  return applyRules('Bash', { command }, rules(over), POLICY);
}

describe('what a pattern lets through', () => {
  it('allows the plain command it names, and reports which pattern fired', () => {
    expect(verdict('npm ci')).toEqual({ kind: 'allow', pattern: 'npm ci' });
    expect(verdict('npm run typecheck')).toEqual({ kind: 'allow', pattern: 'npm run *' });
    // Leading and trailing space is not a different command.
    expect(verdict('  npm ci  ').kind).toBe('allow');
  });

  it('anchors both ends, so a prefix is not a match', () => {
    expect(verdict('sudo npm ci').kind).toBe('undecided');
    expect(verdict('npm cix').kind).toBe('undecided');
  });

  /**
   * Eligible but unmatched is its own answer, not a no.
   *
   * It is what a screener may look at. Collapsing it into `ask` would leave the
   * caller unable to tell "nobody has decided this" from "a rule said no", and
   * the difference is the whole point of the ordering.
   */
  it('reports an unmatched simple command as undecided, not refused', () => {
    expect(verdict('codex exec --help')).toEqual({
      kind: 'undecided',
      command: 'codex exec --help',
    });
    expect(verdict('npm ci', { autoAllow: [] }).kind).toBe('undecided');
  });
});

describe('what a pattern must never let through', () => {
  /**
   * The rule the whole feature rests on. `*` is a glob over a command already
   * proven to contain no shell syntax — without the simple-command check, one
   * `npm run *` would be a standing permission for anything at all.
   */
  it('refuses a chained command even when the prefix matches', () => {
    for (const c of [
      'npm run test && git push',
      'npm run test; rm -rf /',
      'npm run test | tee out',
      'npm run test & npm run lint',
    ]) {
      expect(verdict(c)).toEqual({
        kind: 'ask',
        why: 'chained, quoted or redirected commands always ask',
      });
    }
  });

  it('refuses substitution, redirection, and quoting', () => {
    for (const c of [
      'npm run $(whoami)',
      'npm run `whoami`',
      // denyWritesOutsideWorkspace guards path arguments, not shell redirects.
      'npm run build > /etc/hosts',
      'npm run "test"',
      'npm run test\nrm -rf /',
    ]) {
      expect(verdict(c).kind).toBe('ask');
    }
  });

  /**
   * Config cannot out-vote the publish guard, and it must be refused *before*
   * anything downstream sees it — an `undecided` here would hand `git push` to
   * a screener as an open question.
   */
  it('refuses a guard-denied command however broad the pattern is', () => {
    expect(verdict('git push', { autoAllow: ['*'] })).toEqual({
      kind: 'ask',
      why: 'the publish guard denied it',
    });
    expect(verdict('npm publish', { autoAllow: ['npm *'] }).why).toBe(
      'the publish guard denied it',
    );
    // Denied even with no pattern in play at all, rather than left undecided.
    expect(verdict('git push origin main', { autoAllow: [] }).kind).toBe('ask');
    // The same broad pattern still works for what the guard permits.
    expect(verdict('git status', { autoAllow: ['git *'] }).kind).toBe('allow');
  });

  /**
   * Auto-answering a question would put words in the user's mouth, which is a
   * different and worse thing than running a command they said they trust.
   */
  it('never applies to anything but Bash', () => {
    for (const tool of ['AskUserQuestion', 'Write', 'Edit']) {
      expect(applyRules(tool, { command: 'npm ci' }, rules({ autoAllow: ['*'] }), POLICY).kind).toBe(
        'ask',
      );
    }
  });

  it('refuses input that carries no command string', () => {
    const wide = rules({ autoAllow: ['*'] });
    expect(applyRules('Bash', {}, wide, POLICY).kind).toBe('ask');
    expect(applyRules('Bash', { command: '   ' }, wide, POLICY).kind).toBe('ask');
    expect(applyRules('Bash', null, wide, POLICY).kind).toBe('ask');
  });
});

/**
 * Narrowing beats widening.
 *
 * This is the rule the operator's mental model rests on — "let everything
 * through except these" is only a safe thing to write if the exceptions win.
 * Nothing downstream may override it either, which is why it is decided here
 * rather than left to a caller.
 */
describe('alwaysAsk', () => {
  it('beats a matching autoAllow, and says which pattern stopped it', () => {
    expect(verdict('rm -rf build', { autoAllow: ['*'], alwaysAsk: ['rm *'] })).toEqual({
      kind: 'ask',
      why: 'alwaysAsk "rm *"',
    });
  });

  it('lets everything else through when the allow list is wide open', () => {
    const wide = { autoAllow: ['*'], alwaysAsk: ['rm *', 'curl *'] };
    expect(verdict('npm run build', wide).kind).toBe('allow');
    expect(verdict('curl https://example.com', wide).why).toBe('alwaysAsk "curl *"');
  });

  it('is matched as a whole-command glob like the allow list', () => {
    const wide = { autoAllow: ['*'], alwaysAsk: ['* --force*'] };
    expect(verdict('git clean -xdf --force', wide).kind).toBe('ask');
    expect(verdict('git clean -xdf', wide).kind).toBe('allow');
  });
});

/**
 * A `cd` to the directory the process is already in.
 *
 * Workers prefix it as a hedge, and it used to disqualify the command behind
 * it: four agents in one dispatch stopped on `npm install` and
 * `npm run typecheck`, both of which their operator had pre-approved. The
 * prefix is stripped only when it names exactly the workspace the guard policy
 * already carries, which makes it a provable no-op rather than a judgement.
 */
describe('the redundant cd', () => {
  const WS = process.platform === 'win32' ? 'C:/wt/task' : '/wt/task';
  const P = buildGuardPolicy(WS);

  function at(command: string, over: Partial<PermissionRules> = {}) {
    return applyRules('Bash', { command }, rules(over), P);
  }

  it('is stripped when it names this workspace, so the command behind it counts', () => {
    expect(at(`cd "${WS}" && npm ci`)).toEqual({ kind: 'allow', pattern: 'npm ci' });
    expect(at(`cd '${WS}' && npm run build`)).toEqual({ kind: 'allow', pattern: 'npm run *' });
    expect(at(`cd ${WS} && npm ci`).kind).toBe('allow');
  });

  it('tolerates the slashes and case Windows disagrees with itself about', () => {
    if (process.platform !== 'win32') return;
    expect(at('cd "c:\\WT\\Task" && npm ci').kind).toBe('allow');
    expect(at(`cd "${WS}/" && npm ci`).kind).toBe('allow');
  });

  it('is not stripped when it names anywhere else', () => {
    for (const dir of ['/etc', '/wt/other', '..', '~']) {
      expect(at(`cd "${dir}" && npm ci`), dir).toEqual({
        kind: 'ask',
        why: 'chained, quoted or redirected commands always ask',
      });
    }
  });

  /**
   * Stripping one no-op prefix must not turn into stripping a segment. Every
   * rule still applies to what is left, and nothing lets a second `&&` through.
   */
  it('leaves every other rule applying to what is left', () => {
    // A second segment is still a chain.
    expect(at(`cd "${WS}" && npm ci && git push`).kind).toBe('ask');
    // The guard still decides.
    expect(at(`cd "${WS}" && git push`, { autoAllow: ['*'] })).toEqual({
      kind: 'ask',
      why: 'the publish guard denied it',
    });
    // alwaysAsk still wins.
    expect(at(`cd "${WS}" && rm -rf build`, { autoAllow: ['*'], alwaysAsk: ['rm *'] })).toEqual({
      kind: 'ask',
      why: 'alwaysAsk "rm *"',
    });
    // And an unmatched one is undecided, not allowed.
    expect(at(`cd "${WS}" && codex exec --help`).kind).toBe('undecided');
  });

  it('only takes one, and only at the front', () => {
    expect(at(`cd "${WS}" && cd "${WS}" && npm ci`).kind).toBe('ask');
    expect(at(`npm ci && cd "${WS}"`).kind).toBe('ask');
  });
});
