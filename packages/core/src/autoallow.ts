import type { GuardPolicy } from '@pied/plugin-api';
import { evaluateCommand } from './publish/guard.js';

/**
 * Standing permission for commands the operator already trusts.
 *
 * Every Bash invocation reaches the human gate, which is correct — Bash is the
 * one tool that can leave the worktree — and also means an unattended run stops
 * dead at `npm run typecheck`. A dogfood run spent most of its wall clock parked
 * on commands nobody would have thought twice about.
 *
 * This is the operator pre-committing their own decision, not a new origin
 * getting a gate it did not have. Invariant 2 is about the latter: no config
 * flag lets MCP approve a publish. Nothing here touches `publish.approve` or
 * `approval.resolve`, both of which are `humanGate: true` and unreachable from
 * this path. What is pre-committed is still recorded — the request is logged,
 * and the response is logged with `origin: 'system'` and the pattern that
 * fired, so "what did it let through" stays answerable after the fact.
 *
 * Four rules stand between a pattern and a command, and the order matters:
 *
 *  1. Only `Bash`. A question (`agent.ask`) is never auto-answered — inventing
 *     the user's words is worse than running a command they trust, and there is
 *     no pattern language in which "make up an answer" is safe.
 *  2. The command must be *simple*: every character from a small allow-list, so
 *     no quoting, chaining, substitution, or redirection. This is the rule that
 *     carries the feature. Without it `npm run *` matches
 *     `npm run test && git push`, and a redirect would slip past
 *     `denyWritesOutsideWorkspace` entirely — that check guards path arguments,
 *     not `> /etc/hosts`. An allow-list rather than a deny-list because a
 *     deny-list fails by omission, and here an omission is a silent yes.
 *  3. The layer-2 guard still decides first. A pattern cannot out-vote it — a
 *     config that could unblock `git push` would be a config that turns off
 *     invariant 1.
 *  4. Only then, the pattern itself.
 */

export interface AutoAllowVerdict {
  readonly allowed: boolean;
  /** The pattern that fired. Written to the log so the decision is auditable. */
  readonly pattern?: string;
}

const NO: AutoAllowVerdict = { allowed: false };

/**
 * What a command may contain to be eligible at all.
 *
 * Letters, digits, space, and the punctuation that appears in a flag or a path.
 * Everything a shell treats as syntax is missing on purpose: quotes, dollar,
 * backtick, parentheses, braces, semicolon, ampersand, pipe, angle brackets,
 * backslash, asterisk, tilde, newline.
 */
const SIMPLE_COMMAND = /^[A-Za-z0-9 _\-./:=@,+]+$/;

export function evaluateAutoAllow(
  tool: string,
  input: unknown,
  patterns: readonly string[],
  policy: GuardPolicy,
): AutoAllowVerdict {
  if (patterns.length === 0) return NO;
  if (tool !== 'Bash') return NO;

  const command = commandOf(input);
  if (command === undefined) return NO;
  if (!SIMPLE_COMMAND.test(command)) return NO;
  if (evaluateCommand(command, policy).denied) return NO;

  for (const pattern of patterns) {
    if (toRegExp(pattern).test(command)) return { allowed: true, pattern };
  }
  return NO;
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
