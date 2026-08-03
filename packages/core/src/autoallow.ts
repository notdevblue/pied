import type { GuardPolicy } from '@pied/plugin-api';
import { evaluateCommand } from './publish/guard.js';

/**
 * Which permission requests a person still has to see.
 *
 * Every Bash invocation reaching the human gate is correct — Bash is the one
 * tool that can leave the worktree — and also means an unattended run stops
 * dead at `npm run typecheck`. A dogfood run spent most of its wall clock
 * parked on commands nobody would have thought twice about.
 *
 * What is configured here is the operator pre-committing their own decision,
 * not a new origin getting a gate it did not have. Invariant 2 is about the
 * latter: no config flag lets MCP approve a publish. Nothing on this path
 * touches `publish.approve` or `approval.resolve`, both `humanGate: true` and
 * unreachable from here. What is pre-committed is still recorded — the request
 * is logged, and the response is logged with `origin: 'system'` and whatever
 * decided it.
 *
 * The order below is the design, not an implementation detail, which is why it
 * is one function returning one verdict rather than a set of helpers a caller
 * can run in the wrong sequence. An earlier shape hid the guard check *inside*
 * the allow-list match, so a second caller that skipped the allow list would
 * have skipped the guard with it.
 *
 *  1. Only `Bash`. A question is never answered automatically — inventing the
 *     user's words is worse than running a command they trust, and there is no
 *     rule language in which "make up an answer" is safe.
 *  2. The command must be *simple*: every character from a small allow-list, so
 *     no quoting, chaining, substitution, or redirection. This is the rule the
 *     whole feature rests on. Without it `npm run *` matches
 *     `npm run test && git push`, and a redirect slips past
 *     `denyWritesOutsideWorkspace` entirely — that check guards path arguments,
 *     not `> /etc/hosts`. An allow-list of characters rather than a deny-list,
 *     because a deny-list fails by omission and here an omission is a silent yes.
 *  3. The layer-2 guard. A pattern cannot out-vote it: a config that could
 *     unblock `git push` would be a config that turns off invariant 1.
 *  4. `alwaysAsk`. Narrowing beats widening, always — this is the rule the
 *     operator's whole mental model rests on, so nothing downstream may
 *     override it, including a screener.
 *  5. `autoAllow`.
 *  6. Anything left is `undecided`: eligible, but nothing said yes. The caller
 *     may screen it or send it to a person; both are safe answers.
 */

export interface PermissionRules {
  /** Commands the operator pre-approved. Globs, anchored, whole-command. */
  readonly autoAllow: readonly string[];
  /** Commands that must reach a person even when `autoAllow` matches. */
  readonly alwaysAsk: readonly string[];
}

export type RuleVerdict =
  | { readonly kind: 'allow'; readonly pattern: string }
  | { readonly kind: 'ask'; readonly why: string }
  /** Simple, guard-clean, and matched by nothing. Safe to screen or to ask. */
  | { readonly kind: 'undecided'; readonly command: string };

/**
 * What a command may contain to be eligible at all.
 *
 * Letters, digits, space, and the punctuation that appears in a flag or a path.
 * Everything a shell treats as syntax is missing on purpose: quotes, dollar,
 * backtick, parentheses, braces, semicolon, ampersand, pipe, angle brackets,
 * backslash, asterisk, tilde, newline.
 */
const SIMPLE_COMMAND = /^[A-Za-z0-9 _\-./:=@,+]+$/;

export function applyRules(
  tool: string,
  input: unknown,
  rules: PermissionRules,
  policy: GuardPolicy,
): RuleVerdict {
  if (tool !== 'Bash') return { kind: 'ask', why: `${tool} is never decided automatically` };

  const raw = commandOf(input);
  if (raw === undefined) return { kind: 'ask', why: 'no command to read' };

  const command = withoutRedundantCd(raw, policy.workspaceRoot);
  if (!SIMPLE_COMMAND.test(command)) {
    return { kind: 'ask', why: 'chained, quoted or redirected commands always ask' };
  }
  if (evaluateCommand(command, policy).denied) {
    return { kind: 'ask', why: 'the publish guard denied it' };
  }

  const asked = firstMatch(command, rules.alwaysAsk);
  if (asked !== undefined) return { kind: 'ask', why: `alwaysAsk "${asked}"` };

  const allowed = firstMatch(command, rules.autoAllow);
  if (allowed !== undefined) return { kind: 'allow', pattern: allowed };

  return { kind: 'undecided', command };
}

function firstMatch(command: string, patterns: readonly string[]): string | undefined {
  for (const pattern of patterns) if (toRegExp(pattern).test(command)) return pattern;
  return undefined;
}

/**
 * Drop a leading `cd <this workspace> &&`, and only that.
 *
 * Workers hedge by prefixing their commands with a `cd` to the directory that
 * is already the session's working directory. Telling them not to helps and
 * does not settle it: one dispatch obeyed and the next four did not, and all
 * four stopped on `npm install` and `npm run typecheck` — commands their
 * operator had explicitly pre-approved. Prompt text is a tendency; this is the
 * arithmetic.
 *
 * This is not a hole in rule 2. The prefix has to be a `cd` to *exactly* the
 * workspace root the guard policy already names, so it is a provable no-op:
 * the process is in that directory either way. `cd /etc && rm -rf x` matches
 * nothing here, and the remainder still has to pass the simple-command check,
 * the publish guard, and `alwaysAsk` on its own. What is stripped cannot change
 * what the rest does.
 *
 * One prefix, once, anchored. No general "ignore the leading segment", because
 * the moment the recogniser has to decide whether an arbitrary first command is
 * harmless it is a judgement, and judgements belong to the screener.
 */
export function withoutRedundantCd(command: string, workspaceRoot: string): string {
  const m = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(.+)$/s.exec(command);
  if (!m) return command;
  const target = m[1] ?? m[2] ?? m[3];
  const rest = m[4];
  if (target === undefined || rest === undefined) return command;
  return samePath(target, workspaceRoot) ? rest.trim() : command;
}

/** Windows disagrees with itself about slashes and case; git and agents both. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

function commandOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const raw = (input as Record<string, unknown>)['command'];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * Glob, not regex: `*` for any run of characters, `?` for one, anchored at both
 * ends.
 *
 * A regex in a hand-edited config file is a footgun — an unanchored `npm run`
 * would match `sudo npm run`, and the mistake is invisible until it matters.
 * `*` can expand to `.*` safely only because rule 2 already ruled out every
 * character a shell would act on.
 */
function toRegExp(pattern: string): RegExp {
  const body = [...pattern.trim()].map(translate).join('');
  return new RegExp(`^${body}$`);
}

const NEEDS_ESCAPE = '.+^${}()|[]\\';

function translate(ch: string): string {
  if (ch === '*') return '.*';
  if (ch === '?') return '.';
  return NEEDS_ESCAPE.includes(ch) ? `\\${ch}` : ch;
}
