import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { install, isOnPath, uninstall } from '../src/install.js';

/**
 * Putting `pied` on PATH without publishing anything.
 *
 * `npm i -g` cannot work here — every package this one depends on is
 * unpublished — so the launcher holds an absolute path into this checkout. The
 * consequence is the thing worth pinning down: it points at `dist`, so a
 * rebuild is picked up and a move breaks it.
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pied-install-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('installing', () => {
  it('writes a launcher for every shell that shares the directory', () => {
    const result = install(dir);
    expect(result.written.some((f) => f.endsWith('pied'))).toBe(true);
    if (process.platform === 'win32') {
      // cmd.exe, PowerShell and git-bash all read this one directory and do not
      // agree on what an executable looks like.
      expect(result.written.some((f) => f.endsWith('pied.cmd'))).toBe(true);
    }
  });

  it('points at the build rather than copying it', () => {
    install(dir);
    const sh = readFileSync(join(dir, 'pied'), 'utf8');
    expect(sh).toContain('bin.js');
    expect(sh).toContain('exec node');
  });

  it('bakes in a home only when asked to', () => {
    install(dir);
    expect(readFileSync(join(dir, 'pied'), 'utf8')).not.toContain('PIED_HOME');
    install(dir, '/somewhere');
    expect(readFileSync(join(dir, 'pied'), 'utf8')).toContain('PIED_HOME="/somewhere"');
  });

  it('removes what it wrote, and says so only once', () => {
    install(dir);
    expect(uninstall(dir).length).toBeGreaterThan(0);
    expect(uninstall(dir)).toEqual([]);
  });
});

describe('knowing whether PATH reaches it', () => {
  /**
   * Comparing strings is not enough: a POSIX shell on Windows lists
   * `/c/Users/...` where node says `C:\Users\...`, and a package manager can
   * expose one directory under two names. A working install reported itself
   * unreachable because of exactly that.
   */
  it('matches a directory however PATH happens to spell it', () => {
    const saved = process.env['PATH'];
    try {
      const sep = process.platform === 'win32' ? ';' : ':';
      process.env['PATH'] = `${dir}${sep}/nowhere`;
      expect(isOnPath(dir)).toBe(true);
      expect(isOnPath(join(dir, 'nope'))).toBe(false);
    } finally {
      process.env['PATH'] = saved;
    }
  });
});
