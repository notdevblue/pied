import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ConfigEditError, configFields, configSet } from '../src/config-edit.js';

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
