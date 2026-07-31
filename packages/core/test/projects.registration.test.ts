import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Which commands claim a port, and which only read one.
 *
 * Claiming is how a directory becomes a project, so it is also how the registry
 * fills with places nobody works. `pied schema` prints a JSON Schema and has no
 * opinion about where it ran; it reserved 4517 for whatever folder you happened
 * to be in until this was pinned down.
 */

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, '..', '..', 'cli', 'dist', 'bin.js');

let home: string;
let project: string;

function pied(...args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd: project,
    env: { ...process.env, PIED_HOME: home },
    encoding: 'utf8',
  });
}

function registry(): { dir: string; port: number }[] {
  const path = join(home, 'projects.json');
  if (!existsSync(path)) return [];
  return (JSON.parse(readFileSync(path, 'utf8')) as { projects: { dir: string; port: number }[] })
    .projects;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pied-reg-home-'));
  project = mkdtempSync(join(tmpdir(), 'pied-reg-proj-'));
});

afterEach(() => {
  for (const dir of [home, project]) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!existsSync(CLI))('registering a project', () => {
  it('does not claim a port for a command that never opens a socket', () => {
    pied('schema', 'config');
    pied('config', 'list');
    expect(registry()).toEqual([]);
  });

  it('lists nothing, and says how a project gets on the list', () => {
    expect(pied('project', 'list')).toContain('no projects yet');
  });

  it('claims one for a command that talks to a daemon', () => {
    // --no-start so the command fails to connect; the claim happens first,
    // because the port has to be known before anything can be dialled.
    try {
      pied('status', '--no-start');
    } catch {
      // No daemon is running, which is the point.
    }
    expect(registry().map((p) => resolve(p.dir))).toEqual([resolve(project)]);
  });

  it('forgets one on request, and refuses to forget a stranger', () => {
    try {
      pied('status', '--no-start');
    } catch {
      // As above.
    }
    expect(registry()).toHaveLength(1);
    pied('project', 'forget');
    expect(registry()).toEqual([]);
    expect(() => pied('project', 'forget')).toThrow();
  });
});
