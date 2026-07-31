import { execFile, spawn } from 'node:child_process';

export interface P4Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run `p4` in a directory and report the exit code instead of throwing.
 *
 * Every call runs with the given cwd and relies on `P4CONFIG`: each pool root
 * holds a `.p4config` naming its client, so the client is selected by *where*
 * the command runs rather than by threading `-c` through every call site. That
 * is also what makes an agent's own `p4` commands land in its own workspace
 * without the agent knowing anything about pools.
 */
export function p4(
  cwd: string,
  args: readonly string[],
  timeoutMs = 120_000,
): Promise<P4Result> {
  return new Promise((resolve) => {
    execFile(
      'p4',
      args,
      { cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as unknown as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

/**
 * `p4 <args> -i` with a spec on stdin.
 *
 * Lives here rather than at the call site so every p4 invocation in this plugin
 * goes through one module. That is not tidiness: a second path that spawns p4
 * directly cannot be mocked, and a test that misses it runs against the user's
 * real depot.
 */
export function p4Input(
  cwd: string,
  args: readonly string[],
  input: string,
  timeoutMs = 60_000,
): Promise<P4Result> {
  return new Promise((resolve) => {
    const child = spawn('p4', args, { cwd, windowsHide: true, timeout: timeoutMs });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => resolve({ code: 1, stdout, stderr: `${stderr}${String(err)}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.write(input);
    child.stdin.end();
  });
}

/** `p4 -ztag` output parsed into records. One record per blank-line-separated block. */
export function parseTagged(stdout: string): Record<string, string>[] {
  const records: Record<string, string>[] = [];
  let current: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const trimmed = line.replace(/\r$/, '');
    if (trimmed.trim() === '') {
      if (Object.keys(current).length > 0) {
        records.push(current);
        current = {};
      }
      continue;
    }
    const m = /^\.\.\.\s+(\S+)\s?(.*)$/.exec(trimmed);
    if (m?.[1] !== undefined) current[m[1]] = m[2] ?? '';
  }
  if (Object.keys(current).length > 0) records.push(current);
  return records;
}

/**
 * Local paths of the files open in a changelist.
 *
 * `p4 opened` reports depot paths; the engine and the diff view work in local
 * paths relative to the workspace root, so `clientFile` from the tagged output
 * is what we want — it is already the local path.
 */
export function openedLocalPaths(taggedStdout: string): string[] {
  return parseTagged(taggedStdout)
    .map((r) => r['clientFile'] ?? r['path'] ?? '')
    .filter((p) => p.length > 0);
}

/** Files `p4 resolve` could not merge on its own. */
export function unresolvedPaths(taggedStdout: string): string[] {
  return parseTagged(taggedStdout)
    .map((r) => r['clientFile'] ?? r['fromFile'] ?? '')
    .filter((p) => p.length > 0);
}

export function slotName(base: string, index: number): string {
  return `${base}_pied_${String(index + 1).padStart(2, '0')}`;
}
