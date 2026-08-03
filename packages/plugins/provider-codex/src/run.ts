import { spawn, type ChildProcess } from 'node:child_process';

/**
 * How to actually start `codex` on this machine.
 *
 * On Windows the thing on PATH is not an executable: npm installs `codex`,
 * `codex.cmd` and `codex.ps1` shims, and Node refuses to `execFile` or `spawn`
 * a `.cmd` directly — the same wall `install.ts` hit with `npm prefix -g`. The
 * consequence here was worse than a warning, because every call site failed the
 * same way and each one read as a different problem: `probe()` reported "the
 * `codex` command is not on PATH" about a CLI that was installed and working,
 * the auth check reported unknown, and the protocol drift test skipped itself
 * silently. The provider could not start at all, and said so in three voices.
 *
 * Going through the comspec is the repo's existing answer. The arguments are
 * passed as an array rather than pasted into one command string: a worker's
 * task is one of them, and it contains quotes and spaces.
 *
 * Measured, not assumed — `codex --version`, `codex exec --help`, and a real
 * `codex exec` carrying a multi-word prompt all round-trip through this on
 * Windows, and the last one returned the JSONL this adapter parses.
 */
export function codexCommand(args: readonly string[]): { file: string; argv: string[] } {
  if (process.platform === 'win32') {
    return {
      file: process.env['ComSpec'] ?? 'cmd.exe',
      argv: ['/d', '/s', '/c', 'codex', ...args],
    };
  }
  return { file: 'codex', argv: [...args] };
}

export function spawnCodex(
  args: readonly string[],
  opts: { cwd?: string } = {},
): ChildProcess {
  const { file, argv } = codexCommand(args);
  return spawn(file, argv, {
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** Run codex to completion and hand back its output, or `undefined` if it failed. */
export function codexOutput(args: readonly string[], timeoutMs = 10_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    const proc = spawnCodex(args);
    let out = '';
    const timer = setTimeout(() => {
      proc.kill();
      resolve(undefined);
    }, timeoutMs);
    proc.stdout?.on('data', (c: Buffer) => (out += c.toString()));
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out.trim() : undefined);
    });
  });
}
