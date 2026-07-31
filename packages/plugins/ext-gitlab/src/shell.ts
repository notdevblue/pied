import { execFile } from 'node:child_process';

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run a command and report the exit code rather than throwing.
 *
 * "is glab installed", "is this host logged in", "does this branch already have
 * an MR" are all answered by an exit code; turning them into exceptions would
 * mean try/catch as control flow everywhere.
 */
export function run(
  bin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = 30_000,
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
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
 * The GitLab host behind a remote URL, or undefined when it is not GitLab.
 *
 * Self-hosted instances are the common case — this must not assume gitlab.com.
 * `glab auth status` is the authority on which hosts are configured, so the
 * caller matches this against that list instead of pattern-matching the name.
 */
export function hostOfRemote(url: string): string | undefined {
  const trimmed = url.trim();
  if (trimmed.length === 0) return undefined;

  // git@host:group/project.git
  const scp = /^[\w.-]+@([^:]+):/.exec(trimmed);
  if (scp?.[1]) return scp[1].toLowerCase();

  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Hosts `glab auth status` reports as logged in.
 *
 * The output lists every configured host and only some of them are actually
 * authenticated — a host with an expired token still appears, followed by a 401
 * line. Matching the "Logged in to <host>" line directly avoids having to model
 * the indentation, and it treats an unparseable format as "not logged in",
 * which is the safe direction.
 */
export function parseAuthenticatedHosts(statusOutput: string): string[] {
  const hosts = new Set<string>();
  const re = /Logged in to\s+(\S+)\s+as\s+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(statusOutput)) !== null) {
    if (m[1]) hosts.add(m[1].toLowerCase());
  }
  return [...hosts];
}
