import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config.js';
import { runDoctor } from '../src/doctor/index.js';
import { runStandaloneDoctor } from '../src/doctor/standalone.js';
import { silentLogger } from '../src/logger.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { PluginRegistry } from '../src/plugins/registry.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plugins');

describe('doctor', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pied-doc-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  async function registryWithFixtures(): Promise<PluginRegistry> {
    const registry = new PluginRegistry({
      logger: silentLogger,
      piedHome: home,
      projectDir: home,
      configFor: () => ({}),
      requestUserApproval: async () => false,
      emit: () => {},
    });
    const { loaded, failed } = await loadPlugins([FIXTURES]);
    await registry.init(loaded, failed);
    return registry;
  }

  it('gives every non-passing check a fix command', async () => {
    // This is what makes the diagnose -> fix -> diagnose loop possible for an
    // agent. A failing check with no fix is a dead end.
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
    });
    for (const check of report.checks) {
      if (check.status === 'pass') continue;
      expect(check.fix, `${check.id} has no fix`).toBeDefined();
      expect(check.fix!.command.length, check.id).toBeGreaterThan(0);
    }
  });

  it('explains why a fix is not automatable', async () => {
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
    });
    for (const check of report.checks) {
      if (check.fix && !check.fix.automatable) {
        expect(check.fix.reason, `${check.id} is manual but says nothing about why`).toBeTruthy();
      }
    }
  });

  it('fails when a plugin failed to load, and names it', async () => {
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.some((c) => c.id === 'plugin.bad-version.load')).toBe(true);
  });

  it('warns when a policy toggle weakens an approval gate', async () => {
    const registry = await registryWithFixtures();
    const report = await runDoctor({
      registry,
      config: {
        ...DEFAULT_CONFIG,
        autoPublish: { enabled: true },
        mcp: { allowDirectDispatch: true },
      },
      projectDir: home,
      vcsDetected: 'git',
    });

    const auto = report.checks.find((c) => c.id === 'policy.autoPublish');
    const mcp = report.checks.find((c) => c.id === 'policy.mcpDirectDispatch');
    expect(auto?.status).toBe('warn');
    expect(mcp?.status).toBe('warn');
    // Turning a gate back on is the user's decision, not something an agent
    // should undo on its own initiative.
    expect(auto?.fix?.automatable).toBe(false);
    expect(mcp?.fix?.automatable).toBe(false);
  });

  it('runs standalone without a daemon or an event log', async () => {
    // `pied doctor` is the first command run on a cold clone, so it must not
    // need a running daemon and must not write state.
    const report = await runStandaloneDoctor(home, [FIXTURES]);
    expect(report.checks.some((c) => c.id === 'node.version')).toBe(true);
    expect(report.checks.some((c) => c.id === 'vcs.detected')).toBe(true);
  });

  it('reports no-provider as a failure rather than a silent empty list', async () => {
    const report = await runStandaloneDoctor(home, [join(home, 'nothing-here')]);
    expect(report.ok).toBe(false);
    expect(report.checks.some((c) => c.id === 'plugins.none')).toBe(true);
    expect(report.checks.some((c) => c.id === 'provider.none')).toBe(true);
  });
});
