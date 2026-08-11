import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig, staleConfigKeys } from '../src/config.js';
import { configSet } from '../src/config-edit.js';

/**
 * Defaults, then the machine, then the project.
 *
 * The machine layer exists so "pick a model once" means once. A project that
 * disagrees says so in its own file and wins — the same direction the plugin
 * search path resolves in.
 */

let home: string;
let project: string;
let prev: string | undefined;

beforeEach(() => {
  prev = process.env['PIED_HOME'];
  home = mkdtempSync(join(tmpdir(), 'pied-cfg-home-'));
  project = mkdtempSync(join(tmpdir(), 'pied-cfg-proj-'));
  process.env['PIED_HOME'] = home;
});

afterEach(() => {
  if (prev === undefined) delete process.env['PIED_HOME'];
  else process.env['PIED_HOME'] = prev;
  for (const d of [home, project]) rmSync(d, { recursive: true, force: true });
});

const machine = (o: unknown) => {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify(o));
};
const inProject = (o: unknown) =>
  writeFileSync(join(project, 'pied.config.json'), JSON.stringify(o));

describe('layering', () => {
  it('falls back to the built-in defaults when nothing is set', () => {
    expect(loadConfig(project).config.defaultModel).toBeUndefined();
    expect(loadConfig(project).config.logLevel).toBe('info');
  });

  it('takes the machine layer when the project says nothing', () => {
    machine({ defaultModel: 'sonnet', defaultEffort: 'high' });
    const { config } = loadConfig(project);
    expect(config.defaultModel).toBe('sonnet');
    expect(config.defaultEffort).toBe('high');
  });

  it('lets a project override just the key it names', () => {
    machine({ defaultModel: 'sonnet', defaultEffort: 'high' });
    inProject({ defaultModel: 'opus' });
    const { config } = loadConfig(project);
    expect(config.defaultModel).toBe('opus');
    // Untouched by the project, so the machine's answer survives.
    expect(config.defaultEffort).toBe('high');
  });

  it('merges plugin config by id rather than replacing the object', () => {
    machine({ plugins: { git: { worktreeRoot: '/w' } } });
    inProject({ plugins: { p4: { poolRoot: '/p' } } });
    const { config } = loadConfig(project);
    expect(config.plugins['git']).toEqual({ worktreeRoot: '/w' });
    expect(config.plugins['p4']).toEqual({ poolRoot: '/p' });
  });

  it('says which layer a bad value came from', () => {
    machine({ defaultEffort: 'enormous' });
    const { warnings } = loadConfig(project);
    expect(warnings.join(' ')).toContain('machine');
    expect(warnings.join(' ')).toContain('defaultEffort');
  });

  it('ignores a layer that is not valid JSON instead of failing to start', () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), 'not json');
    inProject({ defaultModel: 'opus' });
    const { config, warnings } = loadConfig(project);
    expect(config.defaultModel).toBe('opus');
    expect(warnings.join(' ')).toContain('not valid JSON');
  });
});

/**
 * What a running process holds, against what the file says now.
 *
 * The incident: `pied config set workspace.setup "npm ci && …"` landed in the
 * file, the daemon kept the snapshot it booted with, and five workspaces were
 * provisioned with none of their dependencies. `doctor` and `config get` both read
 * the file, so both reported the setting as in effect.
 */
describe('staleness', () => {
  it('sees a setting the file has and a running snapshot does not', () => {
    // The shape that makes this easy to get wrong: optional settings are spread in
    // conditionally, so `workspace.setup` is *absent* from the snapshot rather than
    // undefined in it. A walk over one side's keys finds nothing at all.
    inProject({ workspace: { setup: 'npm ci' } });
    expect(staleConfigKeys(DEFAULT_CONFIG, project)).toEqual(['workspace.setup']);
  });

  it('sees one the running snapshot has and the file no longer does', () => {
    const booted = { ...DEFAULT_CONFIG, workspace: { setup: 'npm ci', setupTimeoutMs: 900_000 } };
    expect(staleConfigKeys(booted, project)).toEqual(['workspace.setup']);
  });

  it('says nothing when the two agree', () => {
    inProject({ defaultModel: 'opus', workspace: { setup: 'npm ci' } });
    expect(staleConfigKeys(loadConfig(project).config, project)).toEqual([]);
  });

  it('reaches into a plugin’s own settings', () => {
    // `plugins.<id>.<key>` is arbitrarily deep and not a list anything knows in
    // advance. This is also the half of the incident that looked fine: the gitlab
    // settings written in the same batch happened to equal the defaults, so an MR
    // that appeared read as proof the whole batch had been picked up.
    inProject({ plugins: { gitlab: { draft: false } } });
    const booted = { ...DEFAULT_CONFIG, plugins: { gitlab: { draft: true } } };
    expect(staleConfigKeys(booted, project)).toEqual(['plugins.gitlab.draft']);
  });

  it('treats a list as one setting rather than one per element', () => {
    // `agent.autoAllow.3` in a report is not something a person can act on.
    const booted = { ...DEFAULT_CONFIG, agent: { ...DEFAULT_CONFIG.agent, autoAllow: ['npm *'] } };
    inProject({ agent: { autoAllow: ['npm *', 'ls *'] } });
    expect(staleConfigKeys(booted, project)).toEqual(['agent.autoAllow']);
  });

  it('refuses to answer while a layer is unparseable', () => {
    // A file caught mid-write reads as "every key it held reverted" — a large and
    // wrong diff, on top of the warning that already says what is actually wrong.
    writeFileSync(join(project, 'pied.config.json'), '{ "defaultModel": ');
    expect(staleConfigKeys(DEFAULT_CONFIG, project)).toBeUndefined();
    expect(loadConfig(project).malformed).toBe(true);
  });
});

describe('writing', () => {
  it('puts a machine setting in the machine layer, not the project', () => {
    const result = configSet(project, 'defaultEffort', 'max', 'machine');
    expect(result.file).toBe(join(home, 'config.json'));
    expect(loadConfig(project).config.defaultEffort).toBe('max');
  });

  it('refuses an effort that is not one of the levels', () => {
    expect(() => configSet(project, 'defaultEffort', 'enormous')).toThrow();
  });
});
