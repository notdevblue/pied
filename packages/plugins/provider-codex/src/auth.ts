import { execFile } from 'node:child_process';
import { codexCommand } from './run.js';

/**
 * Whether Codex CLI is authenticated.
 *
 * `codex login status` — measured against codex-cli 0.146.0, where it prints
 * "Logged in using ChatGPT" and exits 0. The first version of this called
 * `codex login --check`, a flag that does not exist: codex answered "error:
 * unexpected argument", which fell through to `unknown`, so a signed-in machine
 * reported as unverifiable and nobody could tell that from a real problem.
 *
 * Only a definite refusal is `out`, the same rule `provider-claude` follows:
 * being unable to check is not evidence of a problem, and refusing to start on
 * it would strand a working machine.
 */

export type AuthState =
  | { readonly kind: 'in'; readonly account: string | undefined }
  | { readonly kind: 'out' }
  | { readonly kind: 'unknown'; readonly detail: string };

const TIMEOUT_MS = 10_000;

export async function checkAuth(run = runCodexLoginStatus): Promise<AuthState> {
  const result = await run();
  if (result === undefined) return { kind: 'unknown', detail: '`codex login status` did not answer' };
  return result;
}

/**
 * Check if codex is logged in.
 *
 * Codex uses `codex login --check` to verify authentication status.
 * If that fails, we try to detect if the CLI can be used at all.
 */
function runCodexLoginStatus(): Promise<AuthState | undefined> {
  return new Promise((resolve) => {
    const { file, argv } = codexCommand(['login', 'status']);
    execFile(
      file,
      argv,
      { windowsHide: true, timeout: TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err) {
          // Check if the error indicates not logged in vs CLI not found
          const output = (stdout + stderr).toLowerCase();
          if (output.includes('not logged in') || output.includes('no api key')) {
            resolve({ kind: 'out' });
          } else if (output.includes('logged in') || output.includes('authenticated')) {
            resolve({ kind: 'in', account: undefined });
          } else {
            // CLI might not exist or other error
            resolve({ kind: 'unknown', detail: `codex login check failed: ${err.message}` });
          }
        } else {
          // Success means logged in
          const output = stdout.trim();
          resolve({ kind: 'in', account: output || undefined });
        }
      },
    );
  });
}

export const NOT_LOGGED_IN =
  'codex is not signed in. Run `codex login` to authenticate.';
