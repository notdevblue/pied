import { execFile } from 'node:child_process';

/**
 * Whether Codex CLI is authenticated.
 *
 * Uses `codex login --check` or falls back to checking if the CLI exists.
 */

export type AuthState =
  | { readonly kind: 'in'; readonly account: string | undefined }
  | { readonly kind: 'out' }
  | { readonly kind: 'unknown'; readonly detail: string };

const TIMEOUT_MS = 10_000;

export async function checkAuth(run = runCodexLoginStatus): Promise<AuthState> {
  const result = await run();
  if (result === undefined) return { kind: 'unknown', detail: '`codex login` did not answer' };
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
    execFile(
      'codex',
      ['login', '--check'],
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
