import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PORT } from '@pied/shared';
import { findProject, forgetProject, listProjects, registerProject, resolvePort } from '../src/projects.js';
import { projectsFile } from '../src/paths.js';

/**
 * Port allocation is load-bearing now.
 *
 * Every project used to default to 4517, so a second one could only be reached
 * by hand-editing its config — and the daemon it collided with would answer for
 * the wrong repository. These tests pin the rules that replaced that.
 */

let home: string;
let prev: string | undefined;

beforeEach(() => {
  prev = process.env['PIED_HOME'];
  home = mkdtempSync(join(tmpdir(), 'pied-projects-'));
  process.env['PIED_HOME'] = home;
});

afterEach(() => {
  if (prev === undefined) delete process.env['PIED_HOME'];
  else process.env['PIED_HOME'] = prev;
  rmSync(home, { recursive: true, force: true });
});

describe('the project registry', () => {
  it('leaves a single-project machine exactly where it was', () => {
    expect(resolvePort('D:/w/alpha')).toBe(DEFAULT_PORT);
  });

  it('gives the next project the next free port instead of a collision', () => {
    expect(resolvePort('D:/w/alpha')).toBe(DEFAULT_PORT);
    expect(resolvePort('D:/w/beta')).toBe(DEFAULT_PORT + 1);
    expect(resolvePort('D:/w/gamma')).toBe(DEFAULT_PORT + 2);
  });

  it('keeps giving a project the same port once it has one', () => {
    const first = resolvePort('D:/w/alpha');
    resolvePort('D:/w/beta');
    expect(resolvePort('D:/w/alpha')).toBe(first);
  });

  it('honours a port the user named, and records it', () => {
    expect(resolvePort('D:/w/alpha', 9000)).toBe(9000);
    expect(findProject('D:/w/alpha')?.port).toBe(9000);
    // Naming a port again is the end of the discussion, even if it moves.
    expect(resolvePort('D:/w/alpha', 9001)).toBe(9001);
    expect(findProject('D:/w/alpha')?.port).toBe(9001);
  });

  it('does not care how a path was spelled', () => {
    resolvePort('D:/w/alpha');
    expect(findProject(resolve('D:/w/alpha'))).toBeDefined();
    expect(resolvePort('D:/w/alpha/../alpha')).toBe(DEFAULT_PORT);
    expect(listProjects()).toHaveLength(1);
  });

  it('lists the most recently started project first', async () => {
    registerProject('D:/w/alpha', 4517);
    await new Promise((res) => setTimeout(res, 5));
    registerProject('D:/w/beta', 4518);
    expect(listProjects().map((p) => p.name)).toEqual(['beta', 'alpha']);
  });

  it('forgets a project without disturbing the others', () => {
    resolvePort('D:/w/alpha');
    resolvePort('D:/w/beta');
    forgetProject('D:/w/alpha');
    expect(listProjects().map((p) => p.name)).toEqual(['beta']);
  });

  it('treats an unreadable registry as an empty one rather than failing to start', () => {
    writeFileSync(projectsFile(), 'not json at all');
    expect(listProjects()).toEqual([]);
    // And it recovers: the next write replaces the rubbish.
    expect(resolvePort('D:/w/alpha')).toBe(DEFAULT_PORT);
    expect(JSON.parse(readFileSync(projectsFile(), 'utf8')).projects).toHaveLength(1);
  });

  it('drops entries that are missing what a client needs to connect', () => {
    writeFileSync(
      projectsFile(),
      JSON.stringify({ version: 1, projects: [{ dir: 'D:/w/alpha' }, { port: 4517 }] }),
    );
    expect(listProjects()).toEqual([]);
  });
});
