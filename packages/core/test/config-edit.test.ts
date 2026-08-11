import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ConfigEditError, configFields, configOrigins, configSet } from '../src/config-edit.js';
import { machineConfigFile } from '../src/paths.js';

/**
 * `pied config set` is handed out by `pied doctor` as a fix command, so what it
 * accepts and what `loadConfig` accepts have to be the same set. A value written
 * successfully and then ignored at load time turns the diagnose/fix loop into a
 * command that reports success and changes nothing.
 */

describe('config set', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pied-cfg-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses a value outside a declared enum instead of writing it', () => {
    // Left to loadConfig this would fall back to info and surface two commands
    // later as a doctor warning about a file the user believed was correct.
    expect(() => configSet(dir, 'logLevel', 'verbose')).toThrow(ConfigEditError);
    expect(() => configSet(dir, 'logLevel', 'debug')).not.toThrow();
    expect(loadConfig(dir).config.logLevel).toBe('debug');
  });

  it('writes the worktree root as a plugin setting the git plugin reads', () => {
    const root = join(dir, 'pool');
    const result = configSet(dir, 'plugins.git.worktreeRoot', root);
    expect(result.value).toBe(root);
    expect(JSON.parse(readFileSync(result.file, 'utf8'))).toEqual({
      plugins: { git: { worktreeRoot: root } },
    });
    // Plugin blocks are passed through untyped, so this is the value the plugin
    // host will hand the provider verbatim.
    expect(loadConfig(dir).config.plugins['git']).toEqual({ worktreeRoot: root });
  });

  it('lists the settings doctor and the plugins name, so a fix command can be believed', () => {
    const fields = configFields(dir);
    for (const path of [
      'logLevel',
      'workspace.setup',
      'plugins.git.worktreeRoot',
      'plugins.p4.poolRoot',
      'plugins.p4.syncTimeoutMs',
    ]) {
      expect(fields.has(path), `${path} is not settable`).toBe(true);
    }
  });

  it('rejects a setting no schema declares rather than writing dead config', () => {
    // The key this replaced: plugins.claude.defaultModel was declared in the
    // manifest and read by nothing, so setting it reported success and did nothing.
    expect(() => configSet(dir, 'plugins.claude.defaultModel', 'opus')).toThrow(ConfigEditError);
  });
});

/**
 * Where a value came from, which is a different question from what it is.
 *
 * A batch of `plugins.gitlab.*` settings a running daemon never picked up
 * produced correct-looking merge requests, because what the daemon was honouring
 * happened to match what had just been written. Working behaviour was then read
 * as proof the configuration had been applied. Provenance is what makes that
 * reading impossible — and it has to be presence in a layer, not a comparison
 * against the layer below, or the coincidence hides it all over again.
 */
describe('config origins', () => {
  let dir: string;
  let home: string;
  beforeEach(() => {
    const base = mkdtempSync(join(tmpdir(), 'pied-origin-'));
    dir = join(base, 'work');
    home = join(base, 'home');
    mkdirSync(dir, { recursive: true });
    mkdirSync(home, { recursive: true });
    process.env['PIED_HOME'] = home;
  });
  afterEach(() => {
    delete process.env['PIED_HOME'];
    rmSync(join(dir, '..'), { recursive: true, force: true });
  });

  it('names the layer that mentions a setting, innermost winning', () => {
    writeFileSync(machineConfigFile(), JSON.stringify({ logLevel: 'warn', defaultModel: 'm' }));
    configSet(dir, 'logLevel', 'debug');
    const origins = configOrigins(dir, ['logLevel', 'defaultModel', 'workspace.setupTimeoutMs']);
    expect(origins.get('logLevel')).toBe('project');
    expect(origins.get('defaultModel')).toBe('machine');
    expect(origins.get('workspace.setupTimeoutMs')).toBe('default');
  });

  it('reports a value equal to the default as coming from the file that names it', () => {
    // The whole point. A diff against the layer below would call this `default`,
    // which is exactly the sentence that let a config nobody had applied look
    // applied.
    configSet(dir, 'logLevel', 'info');
    expect(loadConfig(dir).config.logLevel).toBe('info');
    expect(configOrigins(dir, ['logLevel']).get('logLevel')).toBe('project');
  });

  it('reaches a plugin block, which is where the misreading happened', () => {
    configSet(dir, 'plugins.git.worktreeRoot', join(dir, 'pool'));
    const origins = configOrigins(dir, ['plugins.git.worktreeRoot', 'plugins.p4.poolRoot']);
    expect(origins.get('plugins.git.worktreeRoot')).toBe('project');
    expect(origins.get('plugins.p4.poolRoot')).toBe('default');
  });

  it('says it cannot tell rather than naming a layer it could not read', () => {
    // A layer caught mid-write has fallen through entirely, so every key it holds
    // is attributable to nothing. `loadConfig` warns and `staleConfigKeys` answers
    // undefined for the same reason; guessing here would be the same lie.
    writeFileSync(machineConfigFile(), '{ not json');
    expect(configOrigins(dir, ['logLevel']).get('logLevel')).toBe('unknown');
  });

  it('answers for every path it is asked about', () => {
    // `config get` looks the answer up by key, so a missing entry would be a
    // crash in the one command that exists to explain a value.
    const paths = [...configFields(dir).keys()];
    const origins = configOrigins(dir, paths);
    for (const p of paths) expect(origins.has(p), p).toBe(true);
  });
});
