import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLUGIN_API_VERSION } from '@pied/plugin-api';
import { loadPlugins } from '../src/plugins/loader.js';
import { parseManifest } from '../src/plugins/manifest.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { silentLogger } from '../src/logger.js';
import type { DomainEvent } from '@pied/shared';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, 'fixtures', 'plugins');
const OVERRIDE = join(here, 'fixtures', 'plugins-override');
const EMPTY = join(here, 'fixtures', 'plugins-empty');

function makeRegistry(events: DomainEvent[], home: string): PluginRegistry {
  return new PluginRegistry({
    logger: silentLogger,
    piedHome: home,
    projectDir: home,
    configFor: () => ({}),
    requestUserApproval: async () => false,
    emit: (e) => events.push(e),
  });
}

describe('manifest validation', () => {
  const base = {
    id: 'x',
    kind: 'provider',
    apiVersion: PLUGIN_API_VERSION,
    displayName: 'X',
    entry: './index.mjs',
  };

  it('accepts a well-formed manifest', () => {
    const r = parseManifest(base);
    expect(r.ok).toBe(true);
  });

  it('rejects a mismatched apiVersion and names both versions', () => {
    // Version skew must be explainable, not just "plugin missing".
    const r = parseManifest({ ...base, apiVersion: 999 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain('999');
    expect(r.error).toContain(String(PLUGIN_API_VERSION));
  });

  it('rejects a bad id, kind, or absolute entry', () => {
    expect(parseManifest({ ...base, id: 'Not Valid' }).ok).toBe(false);
    expect(parseManifest({ ...base, kind: 'wat' }).ok).toBe(false);
    expect(parseManifest({ ...base, entry: 'C:/abs/index.mjs' }).ok).toBe(false);
    expect(parseManifest({ ...base, entry: '/abs/index.mjs' }).ok).toBe(false);
  });

  it('rejects secret values disguised as names', () => {
    expect(parseManifest({ ...base, secrets: [{ name: 'A', value: 'B' }] }).ok).toBe(false);
    expect(parseManifest({ ...base, secrets: ['ANTHROPIC_API_KEY'] }).ok).toBe(true);
  });
});

describe('plugin loading', () => {
  it('loads the good ones and reports the bad ones with a reason', async () => {
    const { loaded, failed } = await loadPlugins([FIXTURES]);

    expect(loaded.map((p) => p.id).sort()).toEqual(['ext-ok', 'ext-throws', 'fake']);

    const ids = failed.map((f) => f.id);
    expect(ids).toContain('bad-version');
    // A failure is never silent — each carries text a person or an AI can act on.
    for (const f of failed) expect(f.reason.length).toBeGreaterThan(10);
    expect(failed.find((f) => f.id === 'bad-version')?.reason).toContain('apiVersion');
  });

  it('ignores directories that are not plugins', async () => {
    const { loaded, failed } = await loadPlugins([FIXTURES]);
    expect([...loaded, ...failed].some((p) => p.id === 'not-a-plugin')).toBe(false);
  });

  it('lets a later search dir override the same id', async () => {
    const { loaded } = await loadPlugins([FIXTURES, OVERRIDE]);
    const fake = loaded.filter((p) => p.id === 'fake');
    expect(fake).toHaveLength(1);
    expect(fake[0]?.manifest.displayName).toBe('Overridden fake provider');
  });

  it('returns empty for a missing or empty directory instead of throwing', async () => {
    const missing = await loadPlugins([join(EMPTY, 'does-not-exist')]);
    expect(missing.loaded).toHaveLength(0);
    expect(missing.failed).toHaveLength(0);
  });
});

describe('registry isolation', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pied-reg-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('boots with zero plugins', async () => {
    // The configuration most users actually run: no extensions at all.
    const events: DomainEvent[] = [];
    const registry = makeRegistry(events, home);
    await registry.init([], []);
    expect(registry.providerIds()).toEqual([]);
    expect(registry.statuses()).toEqual([]);
    await expect(registry.notifyPublished({
      agentId: 'a', taskId: 't', changedFiles: [], at: '2026-01-01T00:00:00Z',
    })).resolves.toBeUndefined();
  });

  it('isolates an extension that throws in activate', async () => {
    const events: DomainEvent[] = [];
    const registry = makeRegistry(events, home);
    const { loaded, failed } = await loadPlugins([FIXTURES]);
    await registry.init(loaded, failed);

    const statuses = new Map(registry.statuses().map((s) => [s.id, s]));
    expect(statuses.get('ext-throws')?.status).toBe('failed');
    expect(statuses.get('ext-throws')?.reason).toContain('activation exploded');
    // The others still came up.
    expect(statuses.get('ext-ok')?.status).toBe('loaded');
    expect(registry.provider('fake')).toBeDefined();
  });

  it('keeps a throwing hook from blocking the fan-out', async () => {
    const events: DomainEvent[] = [];
    const registry = makeRegistry(events, home);
    const { loaded, failed } = await loadPlugins([FIXTURES]);
    await registry.init(loaded, failed);

    // ext-ok registers an onPublished hook that throws.
    await expect(
      registry.notifyPublished({
        agentId: 'a', taskId: 't', changedFiles: ['a.ts'], at: '2026-01-01T00:00:00Z',
      }),
    ).resolves.toBeUndefined();
  });

  it('records load outcomes as domain events', async () => {
    const events: DomainEvent[] = [];
    const registry = makeRegistry(events, home);
    const { loaded, failed } = await loadPlugins([FIXTURES]);
    await registry.init(loaded, failed);

    expect(events.some((e) => e.type === 'plugin.loaded' && e.pluginId === 'fake')).toBe(true);
    expect(events.some((e) => e.type === 'plugin.failed' && e.pluginId === 'bad-version')).toBe(true);
  });

  it('collects extension contributions', async () => {
    const events: DomainEvent[] = [];
    const registry = makeRegistry(events, home);
    const { loaded, failed } = await loadPlugins([FIXTURES]);
    await registry.init(loaded, failed);

    expect(registry.mcpServers('orchestrator').map((m) => m.name)).toContain('fixture-mcp');
    expect(registry.orchestratorTools().map((t) => t.tool.name)).toContain('fixture_tool');
    // Worker scope was not requested, so nothing leaks into worker sessions.
    expect(registry.mcpServers('worker')).toHaveLength(0);
  });
});
