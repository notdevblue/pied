import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Putting `pied` on PATH without publishing anything.
 *
 * `npm i -g` is not available here: this is a private monorepo and every
 * package `@pied/cli` depends on is unpublished, so a global install would have
 * nothing to resolve. What works instead is the trick the committed `./pied`
 * launcher already uses — a two-line script holding the absolute path of this
 * checkout's build. It survives a rebuild, because it points at `dist` rather
 * than copying it, and it needs no registry.
 *
 * The consequence is worth saying out loud: the installed command is bound to
 * *this* checkout. Move or delete the repository and the launcher breaks, which
 * is why `pied uninstall` exists and why the installer prints the path it wrote.
 */

export interface InstallResult {
  readonly dir: string;
  readonly written: readonly string[];
  readonly onPath: boolean;
}

function entry(): string {
  // .../packages/cli/dist/install.js -> .../packages/cli/dist/bin.js
  return resolve(dirname(fileURLToPath(import.meta.url)), 'bin.js');
}

/**
 * npm's global bin, which is already on PATH for anyone who has used npm.
 *
 * Guessing a directory and hoping is the alternative, and a launcher somewhere
 * PATH never looks is worse than no launcher: it appears to work and then
 * `pied` is still not found.
 */
export function defaultInstallDir(): string | undefined {
  try {
    const prefix = npmPrefix();
    if (prefix === undefined || prefix.length === 0) return undefined;
    // npm puts binaries in the prefix itself on Windows, and in bin/ elsewhere.
    return process.platform === 'win32' ? prefix : join(prefix, 'bin');
  } catch {
    return undefined;
  }
}

/**
 * `npm prefix -g`, through whatever can actually run npm here.
 *
 * On Windows npm is a `.cmd`, and Node 25 refuses to `execFile` one directly —
 * that is what the `shell: true` deprecation is about. Going through the
 * comspec explicitly does the same job without the warning, and the arguments
 * are three fixed words, so there is nothing to escape.
 */
function npmPrefix(): string | undefined {
  const attempts: readonly (readonly [string, readonly string[]])[] =
    process.platform === 'win32'
      ? [
          [process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', 'npm prefix -g']],
          ['npm', ['prefix', '-g']],
        ]
      : [['npm', ['prefix', '-g']]];

  for (const [file, args] of attempts) {
    try {
      const out = execFileSync(file, [...args], { encoding: 'utf8', windowsHide: true }).trim();
      if (out.length > 0) return out;
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

/**
 * Whether PATH actually reaches this directory.
 *
 * Comparing the strings is not enough. A shell on Windows may list
 * `/c/Users/...` where node says `C:Users...`, and a package manager may
 * expose the same directory through a junction under another name — scoop does
 * both at once, which made a working install report itself as unreachable.
 * Resolving each entry to its real path collapses all of that.
 */
export function isOnPath(dir: string): boolean {
  const raw = process.env['PATH'] ?? '';
  // Decided by what is in the string, not by the platform: a POSIX shell on
  // Windows hands over a colon-separated PATH, and splitting *that* on both
  // separators would cut `C:\Users` in half at the drive letter.
  const parts = raw.includes(';') ? raw.split(';') : raw.split(':');
  const target = realOrSelf(dir);
  return parts.filter((part) => part.length > 0).some((part) => realOrSelf(part) === target);
}

function realOrSelf(dir: string): string {
  // A PATH entry that no longer exists is not a match, but it must not throw
  // either — a stale entry is normal and common.
  try {
    return realpathSync.native(resolve(dir)).toLowerCase();
  } catch {
    return resolve(dir).toLowerCase();
  }
}

/**
 * Both scripts, always.
 *
 * On Windows the same directory has to serve cmd.exe, PowerShell and git-bash,
 * and they do not agree on what an executable looks like. Writing one of them
 * produces a `pied` that works in the shell you happened to test in.
 */
export function install(dir: string, home?: string): InstallResult {
  mkdirSync(dir, { recursive: true });
  const target = entry();
  const written: string[] = [];

  const exportHome = home === undefined ? '' : `export PIED_HOME="${home}"\n`;
  const sh = join(dir, 'pied');
  writeFileSync(
    sh,
    `#!/bin/sh\n# Written by \`pied install\`. Points at ${target}\n${exportHome}exec node "${target}" "$@"\n`,
  );
  chmodSync(sh, 0o755);
  written.push(sh);

  if (process.platform === 'win32') {
    const setHome = home === undefined ? '' : `@set "PIED_HOME=${home}"\r\n`;
    const cmd = join(dir, 'pied.cmd');
    writeFileSync(
      cmd,
      `@echo off\r\nREM Written by \`pied install\`. Points at ${target}\r\n${setHome}node "${target}" %*\r\n`,
    );
    written.push(cmd);
  }

  return { dir, written, onPath: isOnPath(dir) };
}

export function uninstall(dir: string): readonly string[] {
  const removed: string[] = [];
  for (const name of ['pied', 'pied.cmd']) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    rmSync(path, { force: true });
    removed.push(path);
  }
  return removed;
}
