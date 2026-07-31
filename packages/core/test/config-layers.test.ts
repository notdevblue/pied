import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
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
