import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PluginKind } from '@pied/plugin-api';
import { loadPlugins } from '../src/plugins/loader.js';
import { scaffold, validateId } from '../src/scaffold.js';
import { validatePlugin, validateAndLoad } from '../src/validate.js';

describe('validateId', () => {
  it('accepts valid ids', () => {
    expect(validateId('foo')).toBeUndefined();
    expect(validateId('my-plugin')).toBeUndefined();
    expect(validateId('plugin123')).toBeUndefined();
    expect(validateId('a1-b2-c3')).toBeUndefined();
  });

  it('rejects invalid ids', () => {
    expect(validateId('Foo')).toBeDefined();
    expect(validateId('my_plugin')).toBeDefined();
    expect(validateId('-starts-with-dash')).toBeDefined();
    expect(validateId('')).toBeDefined();
    expect(validateId('has space')).toBeDefined();
  });
});

describe('scaffold', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pied-scaffold-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('refuses an invalid id', () => {
    expect(() =>
      scaffold({ kind: 'provider', id: 'Bad-ID', outDir: join(tmpDir, 'bad') }),
    ).toThrow(/lowercase slug/);
  });

  it('refuses an existing directory', () => {
    const dir = join(tmpDir, 'existing');
    mkdirSync(dir);
    expect(() =>
      scaffold({ kind: 'provider', id: 'test', outDir: dir }),
    ).toThrow(/already exists/);
  });

  for (const kind of ['provider', 'vcs', 'extension'] as PluginKind[]) {
    it(`scaffolds a ${kind} plugin with all required files`, () => {
      const outDir = join(tmpDir, `test-${kind}`);
      const result = scaffold({ kind, id: `test-${kind}`, outDir });

      expect(result.ok).toBe(true);
      expect(existsSync(join(outDir, 'pied.plugin.json'))).toBe(true);
      expect(existsSync(join(outDir, 'src', 'index.ts'))).toBe(true);
      expect(existsSync(join(outDir, 'tsconfig.json'))).toBe(true);
      expect(existsSync(join(outDir, 'package.json'))).toBe(true);
    });

    it(`scaffold validates before build for ${kind}`, async () => {
      const outDir = join(tmpDir, `validate-${kind}`);
      scaffold({ kind, id: `validate-${kind}`, outDir });

      const result = await validatePlugin(outDir);
      // Manifest is valid, entry file is not built yet
      expect(result.checks.some((c) => c.id === 'plugin.manifest' && c.status === 'pass')).toBe(
        true,
      );
      expect(result.checks.some((c) => c.id === 'plugin.entry' && c.status === 'fail')).toBe(true);
    });
  }
});

describe('scaffold builds and loads', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pied-scaffold-full-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // A slower test that verifies the scaffold compiles and loads through the
  // real plugin loader. This is the critical invariant: a skeleton that does
  // not compile is worse than no skeleton.
  for (const kind of ['provider', 'vcs', 'extension'] as PluginKind[]) {
    it(
      `${kind} scaffold compiles and loads through the real plugin loader`,
      async () => {
        const id = `full-${kind}`;
        const outDir = join(tmpDir, id);

        scaffold({ kind, id, outDir });

        // Install dependencies and build
        // Use the local @pied/plugin-api from this repo
        const pluginApiDir = resolve(__dirname, '..', '..', 'plugin-api');
        execSync(`npm install "${pluginApiDir}"`, { cwd: outDir, stdio: 'pipe' });
        execSync('npm run build', { cwd: outDir, stdio: 'pipe' });

        // Validate after build
        const validated = await validatePlugin(outDir);
        expect(validated.ok).toBe(true);
        for (const c of validated.checks) {
          if (c.status === 'fail') {
            throw new Error(`Validation failed: ${c.id}: ${c.detail}`);
          }
        }

        // Load through the real plugin loader
        const { loaded, failed } = await loadPlugins([tmpDir]);
        expect(failed.filter((f) => f.id === id)).toHaveLength(0);

        const plugin = loaded.find((p) => p.id === id);
        expect(plugin).toBeDefined();
        expect(plugin?.manifest.kind).toBe(kind);

        // Verify the module shape
        const loadResult = await validateAndLoad(outDir);
        expect(loadResult.ok).toBe(true);
        expect(loadResult.module).toBeDefined();
      },
      { timeout: 60_000 },
    );
  }
});

describe('validatePlugin', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pied-validate-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('fails for non-existent directory', async () => {
    const result = await validatePlugin(join(tmpDir, 'does-not-exist'));
    expect(result.ok).toBe(false);
    expect(result.checks.some((c) => c.id === 'plugin.dir')).toBe(true);
  });

  it('fails for missing manifest', async () => {
    const dir = join(tmpDir, 'empty');
    mkdirSync(dir);
    const result = await validatePlugin(dir);
    expect(result.ok).toBe(false);
    expect(result.checks.some((c) => c.id === 'plugin.manifest')).toBe(true);
  });

  it('provides fix commands in DoctorCheck format', async () => {
    const id = 'fixable';
    const outDir = join(tmpDir, id);

    scaffold({ kind: 'provider', id, outDir });
    const result = await validatePlugin(outDir);

    // Entry file should be missing (not built), and should have a fix command
    const entryCheck = result.checks.find((c) => c.id === 'plugin.entry');
    expect(entryCheck).toBeDefined();
    expect(entryCheck?.status).toBe('fail');
    expect(entryCheck?.fix).toBeDefined();
    expect(entryCheck?.fix?.command).toContain('npm run build');
    expect(entryCheck?.fix?.automatable).toBe(true);
  });
});

/**
 * Static checks cannot see a broken contract.
 *
 * `validatePlugin` reads the manifest, the files and the apiVersion. A plugin
 * whose entry exists but exports nothing the contract requires passes all of
 * that and fails the moment anything loads it — which is precisely the
 * "contract violation" the command is named for. `pied plugin validate` called
 * the static half and reported ok; measured before the change:
 * `validatePlugin -> ok: true`, `validateAndLoad -> ok: false`.
 */
describe('validating a plugin that does not honour its kind', () => {
  it('passes the static checks and fails the loading one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pied-contract-'));
    try {
      const target = join(dir, 'demo');
      await scaffold({ kind: 'provider', id: 'demo', outDir: target });
      mkdirSync(join(target, 'dist'), { recursive: true });
      // The entry exists, so every file check passes; it just is not a provider.
      writeFileSync(join(target, 'dist', 'index.js'), 'export default { apiVersion: 1 };\n', 'utf8');

      expect((await validatePlugin(target)).ok, 'static checks cannot see this').toBe(true);

      const loaded = await validateAndLoad(target);
      expect(loaded.ok).toBe(false);
      expect(loaded.checks.some((c) => c.status === 'fail' && /createAdapter/.test(c.detail))).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
});
