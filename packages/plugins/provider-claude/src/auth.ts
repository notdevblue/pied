import { execFile } from 'node:child_process';

/**
 * Whether Claude Code is signed in.
 *
 * This used to be a guess. `probe()` said authentication "cannot be probed
 * without spending a request" and shipped a pass with some advice attached —
 * which was true of the CLI once and is not now: `claude auth status` answers
 * in JSON without touching the API.
 *
 * It mattered more than a warning. A session started without credentials does
 * not fail; it sits there, so an agent stayed RUNNING with no output and no
 * explanation for as long as anyone was willing to watch it.
 */

export type AuthState =
  | { readonly kind: 'in'; readonly account: string | undefined }
  | { readonly kind: 'out' }
  /** Old CLI, broken install, anything we cannot read. Never blocks a dispatch. */
  | { readonly kind: 'unknown'; readonly detail: string };

interface AuthStatus {
  readonly loggedIn?: boolean;
  readonly email?: string;
  readonly authMethod?: string;
}

const TIMEOUT_MS = 10_000;

export async function checkAuth(run = runClaudeAuthStatus): Promise<AuthState> {
  const raw = await run();
  if (raw === undefined) return { kind: 'unknown', detail: '`claude auth status` did not answer' };
  return parseAuth(raw);
}

/**
 * Only a definite `loggedIn: false` counts as signed out.
 *
 * A CLI too old to know the subcommand, or output shaped differently by a
 * future version, must not stop the user dispatching — being unable to check is
 * not evidence of a problem, and treating it as one turns a working setup into
 * a wall.
 */
export function parseAuth(raw: string): AuthState {
  let parsed: AuthStatus;
  try {
    parsed = JSON.parse(raw) as AuthStatus;
  } catch {
    return { kind: 'unknown', detail: `could not read \`claude auth status\`: ${raw.slice(0, 120)}` };
  }
  if (parsed.loggedIn === true) return { kind: 'in', account: parsed.email ?? parsed.authMethod };
  if (parsed.loggedIn === false) return { kind: 'out' };
  return { kind: 'unknown', detail: '`claude auth status` did not say whether it is logged in' };
}

function runClaudeAuthStatus(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'claude',
      ['auth', 'status'],
      { windowsHide: true, timeout: TIMEOUT_MS },
      (err, stdout) => {
        // A non-zero exit can still carry usable JSON, so the output is tried
        // either way and only silence is treated as no answer.
        const text = stdout.trim();
        resolve(text.length > 0 ? text : err ? undefined : text);
      },
    );
  });
}

export const NOT_LOGGED_IN =
  'claude is not signed in. Run `claude auth login` — it opens a browser, so Pied will not do it for you.';
