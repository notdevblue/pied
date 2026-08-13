import { execFile, spawn } from 'node:child_process';

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Called per non-empty stdout line, so a long publish can report progress. */
  readonly onLine?: (line: string) => void;
}

/**
 * Run an arbitrary shell command for a configured `publishCommand`.
 *
 * `shell: true` so a script or a `gh`/`git push` pipeline runs as written, and a
 * non-zero exit is returned rather than thrown — the caller turns it into a
 * `PublishResult`.
 */
export function runCommand(command: string, opts: RunOptions): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      cwd: opts.cwd,
      ...(opts.env === undefined ? {} : { env: opts.env }),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer =
      opts.timeoutMs && opts.timeoutMs > 0 ? setTimeout(() => child.kill(), opts.timeoutMs) : undefined;
    child.stdout.on('data', (d: Buffer) => {
      const s = d.toString();
      stdout += s;
      if (opts.onLine) {
        for (const line of s.split('\n')) {
          const trimmed = line.replace(/\r$/, '').trimEnd();
          if (trimmed.length > 0) opts.onLine(trimmed);
        }
      }
    });
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}${String(err)}` });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Runs git and returns the exit code instead of throwing.
 *
 * Non-zero is normal here — "is this a repo", "does this ref exist", "did the
 * rebase conflict" are all questions answered by an exit code, and turning them
 * into exceptions would mean try/catch as control flow at every call site.
 */
export function git(cwd: string, args: readonly string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === 'number'
            ? ((err as unknown as { code: number }).code)
            : err
              ? 1
              : 0;
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

export async function gitOk(cwd: string, args: readonly string[]): Promise<boolean> {
  return (await git(cwd, args)).code === 0;
}

export async function gitOut(cwd: string, args: readonly string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r.stdout.trim();
}
