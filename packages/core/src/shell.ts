import { spawn } from 'node:child_process';

export interface ShellResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/**
 * Run a command string the user wrote in `pied.config.json`.
 *
 * `shell: true` on purpose: the value is a command line (`npm ci --prefer-offline`,
 * `uv sync && pre-commit install`), not an argv array, and asking a user to
 * express their build in JSON argv would be worse. It carries the trust of the
 * config file itself — the same trust as the CLI that reads it. Nothing that
 * reaches here comes from a model or from the network.
 *
 * A timeout kills the tree and is reported as such rather than as an exit code,
 * because "npm ci is still going" and "npm ci failed" call for different answers.
 *
 * The child runs with `CI=1` so tools like npm suppress interactive prompts.
 */
export function runShell(cwd: string, command: string, timeoutMs: number): Promise<ShellResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, CI: '1' },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}${String(err)}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut ? `${stderr}\ntimed out after ${timeoutMs}ms` : stderr,
        timedOut,
      });
    });
  });
}

/** Last `max` characters, so a failure report carries the error and not the banner. */
export function tail(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `...${trimmed.slice(-max)}`;
}
