import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config.js';
import { appendLineCommand, runDoctor } from '../src/doctor/index.js';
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
  let prevHome: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pied-doc-'));
    // The standalone path reads the machine config layer and the project registry
    // from PIED_HOME, so without this a developer's own `workspace.setup` or a port
    // they happen to have a daemon on decides what these checks report.
    prevHome = process.env['PIED_HOME'];
    process.env['PIED_HOME'] = home;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env['PIED_HOME'];
    else process.env['PIED_HOME'] = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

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

  /**
   * A running daemon serving configuration nobody can see any more.
   *
   * `pied config set workspace.setup …` wrote the file; the daemon kept the
   * snapshot it booted with. doctor warned, the user fixed it, doctor re-read the
   * file and the warning was gone — so the diagnose→fix loop reported itself
   * complete while five workspaces went out with no dependencies in them.
   */
  it('fails when a running process holds configuration the file has moved past', async () => {
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      live: { staleConfigKeys: ['workspace.setup'], port: 4517, startedAt: '2026-08-11T00:00:00Z' },
    });
    const check = report.checks.find((c) => c.id === 'config.stale');
    // A fail, not a warn: `ok` is "no fail anywhere" and an agent loops until
    // `ok`, so a warn would end that loop with the old values still in effect —
    // the same false completion this check exists to end.
    expect(check?.status).toBe('fail');
    expect(report.ok).toBe(false);
    expect(check?.detail).toContain('workspace.setup');
    expect(check?.detail).toContain('4517');
    // A command, and an automatable one, now that `pied stop` exists. This was
    // prose and `automatable: false` for exactly one reason — there was no command
    // to name — and that made this the check an unattended setup could never get
    // past. What kept it honest moves into the command instead: `pied stop`
    // refuses while any session is live, so the loop succeeds on the cold setup
    // this check was written for and stops loudly on a busy machine rather than
    // spending five agents' turns. `--force` is where that decision lives.
    expect(check?.fix?.command).toBe('pied stop');
    expect(check?.fix?.automatable).toBe(true);
    expect(check?.fix?.reason).toContain('--force');
  });

  it('still reports it when there is no port or start time to name', async () => {
    // What `doctor.run` reaches over the bus: the engine answers from inside the
    // process, where the snapshot *is* what is running — but it knows neither which
    // port the daemon around it bound nor whether there is a daemon at all. This is
    // the rendering a `/system` panel shows, so the sentence has to survive both
    // slots being empty.
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      live: { staleConfigKeys: ['agent.autoAllow', 'workspace.setup'] },
    });
    const check = report.checks.find((c) => c.id === 'config.stale');
    expect(check?.status).toBe('fail');
    expect(check?.detail).toContain('2 setting(s)');
    expect(check?.detail).toContain('agent.autoAllow, workspace.setup');
    expect(check?.detail).not.toMatch(/ {2}|,,| ,/);
    expect(check?.fix?.command).not.toContain('undefined');
  });

  it('passes only once something answered, and stays silent when nothing did', async () => {
    const current = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      live: { staleConfigKeys: [], port: 4517 },
    });
    expect(current.checks.find((c) => c.id === 'config.stale')?.status).toBe('pass');

    // Nothing answered: absent, never a pass. A daemon that was never reached, one
    // serving another project, one too old to answer — reporting any of those as
    // "current" is the same unverified claim in a new place.
    const nothing = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
    });
    expect(nothing.checks.some((c) => c.id === 'config.stale')).toBe(false);
  });

  it('says nothing about staleness standalone with no daemon up', async () => {
    // The standalone path asks over HTTP, because whether a daemon is up is
    // answered by asking it and by nothing else. Nobody is listening for this
    // temp directory, so there is no answer and therefore no check.
    const report = await runStandaloneDoctor(home, [FIXTURES]);
    expect(report.checks.some((c) => c.id === 'config.stale')).toBe(false);
    expect(report.checks.some((c) => c.id === 'build.stale')).toBe(false);
  });

  it('fails when the daemon booted before the build on disk', async () => {
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      live: { staleConfigKeys: [], port: 4517, startedAt: '2026-08-11T00:00:00Z' },
      // The build was written a day after the daemon started.
      buildMtimeMs: Date.parse('2026-08-12T00:00:00Z'),
    });
    const check = report.checks.find((c) => c.id === 'build.stale');
    // A fail and a `pied stop`, exactly like `config.stale`: the daemon is serving
    // an old engine, and the diagnose→fix loop must not finish while it is.
    expect(check?.status).toBe('fail');
    expect(report.ok).toBe(false);
    expect(check?.detail).toContain('4517');
    expect(check?.fix?.command).toBe('pied stop');
    expect(check?.fix?.automatable).toBe(true);
    expect(check?.fix?.reason).toContain('--force');
  });

  it('passes when the daemon is at least as new as the build', async () => {
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      live: { staleConfigKeys: [], port: 4517, startedAt: '2026-08-12T00:00:00Z' },
      buildMtimeMs: Date.parse('2026-08-11T00:00:00Z'),
    });
    expect(report.checks.find((c) => c.id === 'build.stale')?.status).toBe('pass');
  });

  it('is absent when the build mtime or the daemon start time is unknown', async () => {
    // No `buildMtimeMs`: the caller could not read the build, so silence — never a
    // pass from a freshness nobody verified. This is also the engine-internal path,
    // which passes neither a start time nor a build mtime.
    const noBuild = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      live: { staleConfigKeys: [], port: 4517, startedAt: '2026-08-11T00:00:00Z' },
    });
    expect(noBuild.checks.some((c) => c.id === 'build.stale')).toBe(false);

    const noStart = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      live: { staleConfigKeys: [] },
      buildMtimeMs: Date.parse('2026-08-12T00:00:00Z'),
    });
    expect(noStart.checks.some((c) => c.id === 'build.stale')).toBe(false);
  });

  /**
   * `.pied/` holds the event log, and git was never told to ignore it — so every
   * `git status` in the project reported Pied's state as untracked work. Measured
   * on a real repository.
   */
  it('warns when git does not ignore Pied’s own state directory, and the fix resolves it', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'pied-doc-ignore-'));
    try {
      execFileSync('git', ['init', repo], { windowsHide: true });
      const deps = {
        registry: await registryWithFixtures(),
        config: DEFAULT_CONFIG,
        projectDir: repo,
        vcsDetected: 'git',
      };
      const check = (await runDoctor(deps)).checks.find((c) => c.id === 'project.stateIgnored');
      expect(check?.status).toBe('warn');
      // Git's own local excludes, not the user's `.gitignore`: nothing to commit,
      // and no file somebody else wrote is touched.
      expect(check?.fix?.automatable).toBe(true);
      // Node rather than `>>`. Measured: Windows PowerShell 5.1 appends UTF-16LE,
      // which leaves the file half one encoding and half the other, git still
      // answering "not ignored", and the diagnose→fix loop running forever over a
      // file it corrupted on the way past — while marked automatable, so nobody is
      // watching when it happens.
      expect(check?.fix?.command).not.toContain('>>');
      expect(check?.fix?.command).toMatch(/^node -e "require\('fs'\)\.appendFileSync\(/);

      // The one thing that makes a fix a fix: doing it makes the check pass. Run
      // through node directly rather than through a shell — the shells were each
      // measured separately, and a test that picks one is a test about that shell.
      const js = /^node -e "(.*)"$/.exec(check!.fix!.command)?.[1];
      expect(js).toBeTruthy();
      execFileSync(process.execPath, ['-e', js!], { cwd: repo, windowsHide: true });
      const after = await runDoctor(deps);
      expect(after.checks.some((c) => c.id === 'project.stateIgnored')).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('ships the ignore check without a fix rather than one that will not parse', () => {
    // A quote in the path cannot go inside the quoted string the command is built
    // from. A check with no fix is a dead end and that is allowed; a fix that fails
    // to parse is the non-terminating loop the contract forbids.
    expect(appendLineCommand("/tmp/o'brien/.git/info/exclude", '.pied/')).toBeUndefined();
    // Backslashes are normalised rather than refused: `--git-path` answers with
    // forward slashes, but a path is not worth losing the fix over either way.
    expect(appendLineCommand('C:\\r\\n\\o\\.git\\info\\exclude', '.pied/')).toContain(
      "'C:/r/n/o/.git/info/exclude'",
    );
  });

  it('says nothing about ignoring state where git cannot answer', async () => {
    // `check-ignore` exits 128 outside a repository. A warning about nothing is
    // worse than no warning, so the check is absent rather than firing — and this
    // is also why it is asked at all rather than `.gitignore` being parsed.
    const report = await runDoctor({
      registry: await registryWithFixtures(),
      config: DEFAULT_CONFIG,
      projectDir: home,
      vcsDetected: 'git',
    });
    expect(report.checks.some((c) => c.id === 'project.stateIgnored')).toBe(false);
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
