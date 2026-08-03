import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config.js';
import { runDoctor } from '../src/doctor/index.js';
import { runStandaloneDoctor } from '../src/doctor/standalone.js';
import { configFields } from '../src/config-edit.js';
import { silentLogger } from '../src/logger.js';
import { bundledPluginsDir } from '../src/paths.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { PluginRegistry } from '../src/plugins/registry.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plugins');

/** Pied commands that only report. None of them can ever resolve a check. */
const READ_ONLY_COMMANDS = [
  'pied plugin list',
  'pied plugin validate',
  'pied schema',
  'pied doctor',
  'pied status',
  'pied config get',
  'pied config list',
  'pied logs',
  'pied attach',
];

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

  it('never offers a read-only command as an automatable fix', async () => {
    // The earlier version of this test demanded a fix on every non-passing
    // check, and six call sites satisfied it by handing out `pied plugin list`.
    // An agent looping diagnose -> fix -> diagnose then runs a command that
    // changes nothing and diagnoses the same failure forever. A dead end is
    // strictly better than a non-terminating loop, so the invariant is about
    // honesty, not coverage.
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      searchPaths: [FIXTURES],
    });
    for (const check of report.checks) {
      if (!check.fix) {
        expect(check.detail.length, `${check.id} has neither a fix nor a detail`).toBeGreaterThan(0);
        continue;
      }
      expect(check.fix.command.length, check.id).toBeGreaterThan(0);
      if (check.fix.automatable) {
        expect(
          READ_ONLY_COMMANDS.some((c) => check.fix!.command.startsWith(c)),
          `${check.id} tells an agent to run "${check.fix.command}", which changes nothing`,
        ).toBe(false);
      }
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

  it('points an unknown defaultProvider at the command that changes it', async () => {
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: { ...DEFAULT_CONFIG, defaultProvider: 'nope' },
      projectDir: home,
    });
    const check = report.checks.find((c) => c.id === 'config.defaultProvider');
    expect(check?.status).toBe('fail');
    expect(check?.fix?.command).toMatch(/^pied config set defaultProvider /);
    // Which provider they meant is a user decision, not a guess.
    expect(check?.fix?.automatable).toBe(false);
  });

  it('warns when a project installs dependencies but nothing provisions a workspace', async () => {
    // A worktree holds tracked files and nothing else, so without a setup
    // command an agent can edit code it has no way to build or test.
    writeFileSync(join(home, 'package-lock.json'), '{}', 'utf8');
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
    });
    const check = report.checks.find((c) => c.id === 'workspace.setup');
    expect(check?.status).toBe('warn');
    expect(check?.fix?.command).toBe('pied config set workspace.setup "npm ci"');
    expect(check?.fix?.automatable).toBe(false);
  });

  it('says nothing about provisioning once a setup command is configured', async () => {
    writeFileSync(join(home, 'package-lock.json'), '{}', 'utf8');
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: { ...DEFAULT_CONFIG, workspace: { setup: 'npm ci', setupTimeoutMs: 1000 } },
      projectDir: home,
    });
    expect(report.checks.some((c) => c.id === 'workspace.setup')).toBe(false);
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

  it('rolls the detected VCS provider’s own checks into the report', async () => {
    // These were written, documented as "rolled into pied doctor verbatim", and
    // never run: the VCS arrived here as an id string rather than a provider, so
    // nothing called probe(). A repo with no remote is the cheapest observable
    // proof that it does now — publishing from it would fail.
    const repo = mkdtempSync(join(tmpdir(), 'pied-doc-repo-'));
    try {
      execFileSync('git', ['init', repo], { windowsHide: true });
      const report = await runStandaloneDoctor(repo, [bundledPluginsDir()]);
      const check = report.checks.find((c) => c.id === 'vcs.git.remote');
      expect(check?.status).toBe('warn');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('reports no-provider as a failure rather than a silent empty list', async () => {
    const report = await runStandaloneDoctor(home, [join(home, 'nothing-here')]);
    expect(report.ok).toBe(false);
    expect(report.checks.some((c) => c.id === 'plugins.none')).toBe(true);
    expect(report.checks.some((c) => c.id === 'provider.none')).toBe(true);
  });
  /**
   * Every fix doctor prints has to be a command that exists.
   *
   * The contract is that an agent loops diagnose -> fix -> diagnose, so a fix
   * naming a setting `pied config set` rejects is worse than no fix at all: the
   * loop runs forever against a check nothing changed. Three settings shipped
   * that way — `agent.autoAllow`, `agent.alwaysAsk`, `agent.screen.*` were read
   * from the file and honoured, but never added to the config schema the field
   * registry is built from, so the fix command errored.
   */
  it('only hands out fixes that name a setting config set accepts', async () => {
    // Every policy toggle turned on at once, so the checks that carry a
    // `config set` fix all fire and there is something to verify.
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: {
        ...DEFAULT_CONFIG,
        autoPublish: { enabled: true },
        mcp: { allowDirectDispatch: true },
        agent: {
          autoAllow: ['npm run *'],
          alwaysAsk: ['rm *'],
          screen: { enabled: true },
        },
      },
      projectDir: home,
      searchPaths: [FIXTURES],
    });

    const fields = configFields(home);
    let checked = 0;
    for (const check of report.checks) {
      const command = check.fix?.command;
      if (command === undefined) continue;
      const m = /^pied config set (?:--machine )?([\w.]+)/.exec(command);
      if (!m) continue;
      checked++;
      expect(fields.has(m[1]!), `${check.id} offers "${command}"`).toBe(true);
    }
    // Otherwise this passes by finding nothing to check, which is how a net
    // like this quietly stops being one.
    expect(checked).toBeGreaterThan(2);
  });

  it('knows the permission settings, including the list-valued ones', () => {
    const fields = configFields(home);
    expect(fields.get('agent.autoAllow')?.type).toBe('string[]');
    expect(fields.get('agent.alwaysAsk')?.type).toBe('string[]');
    expect(fields.get('agent.screen.enabled')?.type).toBe('boolean');
    expect(fields.get('agent.screen.model')?.type).toBe('string');
  });
});
