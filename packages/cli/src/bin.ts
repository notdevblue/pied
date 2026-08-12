#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ConfigEditError,
  Daemon,
  PlanParseError,
  SCHEMA_NAMES,
  askDaemonConfig,
  buildIsStale,
  configFields,
  configGet,
  configOrigins,
  configSet,
  createRuntime,
  daemonLogFile,
  findProject,
  findProjectVcs,
  forgetProject,
  listProjects,
  loadConfig,
  newestBuildMtime,
  parsePlanFile,
  resolvePort,
  runStandaloneDoctor,
  scaffold,
  schemaFor,
  validateAndLoad,
  type ConfigView,
  type PlanFile,
  type SchemaName,
} from '@pied/core';
import type { PluginKind } from '@pied/plugin-api';
import type { TaskSpec } from '@pied/shared';
import { DEFAULT_PORT } from '@pied/shared';
import { CliError, DaemonClient } from './client.js';
import { defaultInstallDir, install, uninstall } from './install.js';
import {
  activeAgents,
  emitError,
  emitJson,
  emitLine,
  emitNote,
  eventsForAgent,
  renderConfigOrigin,
  renderDoctor,
  renderNotInEffect,
  renderStaleBuild,
  renderStatus,
  renderStopped,
} from './output.js';

const HELP = `pied — agent orchestrator

  Every command but \`tui\` is non-interactive and accepts --json. Logs go to
  stderr, payloads to stdout, so \`pied <cmd> --json | jq\` works unfiltered.

setup
  pied doctor [--json]            diagnose; every problem carries the next command to run
  pied schema <name>              config | events | protocol | plugin | task
  pied config list                every setting, with its type
  pied config get [path]          effective config, or one value
  pied config set <path> <value>  e.g. pied config set defaultProvider claude
        [--machine]               write the machine layer instead of the project's
  pied install [--dir D]          put \`pied\` on PATH, pointing at this checkout
  pied uninstall [--dir D]        take it off again
  pied plugin list [--json]       loaded and failed plugins
  pied plugin scaffold --kind K --id I --out D
                                  generate a new plugin skeleton (provider|vcs|extension)
  pied plugin validate <dir>      check a plugin for contract violations; imports its
                                  entry point, so it runs the plugin's own code
  pied project list [--json]      every project this machine knows, and its port
  pied project forget [dir]       drop one from that list; its history stays put
  pied vcs setup                  one-time provisioning (the Perforce pool's first sync)

running
  pied daemon [--port N]          run the daemon in the foreground
  pied stop [--force]             stop this project's daemon; the next command starts
                                  a new one, which is how a config edit takes effect.
                                  Refuses while a session is live unless --force:
                                  each one loses the turn it is in, though every
                                  workspace survives and is re-attached or ORPHANED
  pied mcp                        run the MCP server on stdio (for AI clients)
  pied tui                        the dashboard, in this terminal
  pied open                       start the daemon if needed and open the browser
  pied events [--since N] [--agent ID] [--json]
                                  dump the event log and exit
  pied attach [--since N]         stream the event log as JSONL (runs until killed)
  pied status [--all] [--json]    agents, plans, pending questions; published,
                                  completed and discarded agents are hidden unless
                                  --all, and the count of them is printed
  pied logs [--lines N]           the background daemon's own log

work
  pied plan "<request>"           let the orchestrator split it into a plan you approve
  pied dispatch --task "..."      start one agent directly, skipping the plan
        [--title T] [--provider P] [--model M] [--validate CMD]
  pied propose --file plan.json   propose a multi-task plan for approval; the file is
                                  an array of tasks (or {tasks, note}) and is checked
                                  before anything is proposed — \`pied schema task\`
  pied approve-plan <planId>      approve a proposal and dispatch its agents
  pied reject-plan <planId> ["<why>"]
  pied answer <agentId> <requestId> "<text>"
  pied allow  <agentId> <requestId>
  pied deny   <agentId> <requestId> ["<why>"]
  pied diff   <agentId> [file]
  pied approve <agentId>          approve the publish (push/submit)
  pied validate <agentId>         run its validate command again
  pied rebase <agentId>           sync it onto what has been published since and run
                                  that check again — for coupling no file overlap
                                  shows, which is the only kind the core cannot see
  pied park   <agentId>           stop it and keep the workspace; resume later
  pied resume <agentId>           pick a parked agent back up
  pied discard <agentId>
  pied confirm|reject <approvalId>  decide an extension's outbound action

exit codes
  0 ok   1 error   2 usage   3 doctor found failures
`;

/**
 * How long the daemon waits between answering `daemon.stop` and closing.
 *
 * The reply travels over the socket the stop terminates, and `ws.send` only
 * queues into it — so without a gap the caller can be handed a closed connection
 * instead of the answer it asked for. `DaemonClient` settles a pending request on
 * close for the same reason, from the other end; between them a `pied stop`
 * cannot hang, which matters most in the unattended loop this command exists for.
 */
const STOP_GRACE_MS = 250;

/** Commands that never open a socket, and so never need a port of their own. */
const DAEMON_FREE = new Set([
  'schema',
  'config',
  'logs',
  'doctor',
  'project',
  'plugin',
  'install',
  'uninstall',
  'mcp',
]);

/**
 * Commands that reach a daemon only when one is already there.
 *
 * `stop` is the whole set, and it cannot join `DAEMON_FREE` — it does open a
 * socket. What it must not do is *reserve* a port: starting a daemon in order to
 * kill it would register a directory nobody works in, which is the registry
 * litter the daemon-free rule exists to prevent, arrived at from the other side.
 * Finding nothing is also an answer rather than an error here.
 */
const NEVER_STARTS = new Set(['stop']);

/**
 * Commands that create work, and so need a directory a workspace can come from.
 *
 * Checked before a port is resolved, because reserving one *is* how a directory
 * becomes a project: a single `pied propose` in a scratch folder registered it,
 * took port 4519, wrote an event log into it and recorded a plan there — and back
 * in the repository `pied reject-plan <id>` answered `no plan`. The engine refuses
 * the same three now, which is what covers the browser and MCP; this is what stops
 * the litter, since by the time the daemon can answer it has already been started.
 *
 * Deliberately only these three. Read-only and diagnostic commands (`doctor`,
 * `status`, `config`, `schema`, `logs`, `project`, `plugin`, `events`, `attach`,
 * `stop`) have to work anywhere — `doctor` is the command this error points at, and
 * refusing it would take away the tool you diagnose the refusal with. Commands
 * that act on something already created (`approve`, `discard`, `answer`, `diff`,
 * `park`, `resume`, `vcs setup`, …) are left alone too: they can only name work in
 * a project that already exists, and blocking them would strand it in a directory
 * whose plugin stopped claiming it — a moved `plugins.git.worktreeRoot` is a case
 * `vcs-git`'s own `probe()` reports as a warning rather than a failure.
 */
const CREATES_WORK = new Set(['plan', 'propose', 'dispatch']);

function webDir(): string | undefined {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');
  return existsSync(dir) ? dir : undefined;
}

/**
 * The TUI is reached by path, not by import specifier.
 *
 * `@pied/tui` depends on this package for the daemon client, so declaring it as
 * a dependency here would be a cycle — which npm tolerates and `tsc --build`
 * does not. Resolving the built entry relative to this file is the same trick
 * `webDir` already uses for the SPA, and it keeps ink out of the module graph
 * of every other command.
 */
function tuiEntry(): string | undefined {
  const entry = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'tui',
    'dist',
    'index.js',
  );
  return existsSync(entry) ? entry : undefined;
}

/**
 * The MCP server is reached by path for the same reason as the TUI.
 *
 * It depends on @pied/core but not on the CLI, so there's no cycle risk — it is
 * kept out of the module graph to avoid pulling in @modelcontextprotocol/sdk for
 * every CLI command.
 */
function mcpEntry(): string | undefined {
  const entry = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'mcp',
    'dist',
    'index.js',
  );
  return existsSync(entry) ? entry : undefined;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      port: { type: 'string' },
      task: { type: 'string' },
      title: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      fresh: { type: 'boolean', default: false },
      // Declared rather than left to `strict: false`, which tolerates an unknown
      // flag by ignoring it — a switch that reads as accepted and does nothing.
      force: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      agent: { type: 'string' },
      validate: { type: 'string' },
      file: { type: 'string' },
      since: { type: 'string' },
      lines: { type: 'string' },
      'no-start': { type: 'boolean', default: false },
      machine: { type: 'boolean', default: false },
      dir: { type: 'string' },
      home: { type: 'string' },
      kind: { type: 'string' },
      id: { type: 'string' },
      out: { type: 'string' },
    },
  });

  const cmd = positionals[0];
  if (!cmd || values['help'] === true) {
    emitLine(HELP);
    return cmd ? 0 : 2;
  }

  const projectDir = process.cwd();
  const asJson = values['json'] === true;
  const { config, path: projectConfigFile, machinePath } = loadConfig(projectDir);
  // The registry, not the config default, decides where this project answers.
  // Every project used to default to 4517, so the second one on a machine could
  // only be reached by hand-editing its config — and a surface watching several
  // at once had nowhere to look them up.
  const explicitPort = values['port']
    ? Number.parseInt(String(values['port']), 10)
    : config.port === DEFAULT_PORT
      ? undefined
      : config.port;
  // Claiming a port is how a directory becomes a project, so only the commands
  // that could actually need one do it. `pied schema` prints a JSON Schema and
  // has no opinion about where it was run; reserving 4517 for whatever folder
  // you happened to be in is how a registry fills up with places you have never
  // worked. Reading is always safe.
  // Before the port, which is the thing that would register this directory.
  if (CREATES_WORK.has(cmd) && (await findProjectVcs(projectDir)) === undefined) {
    throw new CliError({
      code: 'vcs.missing',
      message: `no vcs plugin claims ${projectDir}, so nothing dispatched here could be given a workspace`,
      hint: 'Run this from inside the repository you want the work done in. `pied doctor` names the plugins that were asked and where they were looked for.',
    });
  }

  const port =
    DAEMON_FREE.has(cmd) || NEVER_STARTS.has(cmd)
      ? (explicitPort ?? findProject(projectDir)?.port ?? config.port)
      : resolvePort(projectDir, explicitPort);

  // --- commands that never need a daemon -----------------------------------

  if (cmd === 'schema') {
    const name = positionals[1] as SchemaName | undefined;
    // From core rather than a copy here: a name this rejects and `schemaFor`
    // handles is a schema nobody can print, and the help pointed at exactly that
    // kind of gap already.
    if (!name || !SCHEMA_NAMES.includes(name)) {
      throw new CliError(
        { code: 'usage', message: `schema name must be one of ${SCHEMA_NAMES.join(' | ')}` },
        2,
      );
    }
    emitJson(schemaFor(name));
    return 0;
  }

  if (cmd === 'config') {
    // Daemon-free on purpose: `pied doctor` names this as a fix command, and
    // doctor itself runs before anything is up. Asking a daemon that is *already*
    // there does not change that — nothing is started, and a cold clone gets the
    // same silence it always did.
    const action = positionals[1];
    const files = { project: projectConfigFile, machine: machinePath };
    if (action === 'set') {
      const key = requireArg(positionals[2], 'setting');
      const value = requireArg(positionals[3], 'value');
      const result = configSet(
        projectDir,
        key,
        value,
        values['machine'] === true ? 'machine' : 'project',
      );
      // Writing the file and changing what Pied does were the same sentence until
      // a daemon started outliving an edit. It holds the snapshot it booted with,
      // so reporting only the write is how five workspaces were provisioned with
      // no `workspace.setup` while both `config set` and `config get` agreed it
      // was set. Asked after the write, so the answer is about this key.
      const live = await askDaemonConfig(projectDir, config.port);
      // This key, not "anything is stale": something else being out of date says
      // nothing about the setting the user just wrote, and claiming otherwise
      // would be the same overreach in the opposite direction.
      const stale = live !== undefined && live.staleConfigKeys.includes(result.path);
      if (asJson) {
        emitJson({
          ...result,
          // Omitted entirely when nothing answered — a caller must not be able to
          // read silence as "in effect".
          ...(live === undefined
            ? {}
            : {
                live: {
                  inEffect: !stale,
                  ...(live.port === undefined ? {} : { port: live.port }),
                  ...(live.startedAt === undefined ? {} : { startedAt: live.startedAt }),
                },
              }),
        });
      } else {
        emitLine(`${result.path} = ${JSON.stringify(result.value)}  (${result.file})`);
      }
      if (stale) emitNote(renderNotInEffect([result.path], live!));
      return 0;
    }
    if (action === 'get' || action === undefined) {
      const key = positionals[2];
      const result = configGet(projectDir, key);
      const live = await askDaemonConfig(projectDir, config.port);
      if (key === undefined) {
        const origins = configOrigins(projectDir, [...configFields(projectDir).keys()]);
        // Additive: `file`, `exists`, `effective` and `warnings` are untouched, so
        // a caller reading those cannot tell this changed.
        emitJson({
          ...(result as ConfigView),
          origins: Object.fromEntries(origins),
          ...(live === undefined ? {} : { live: { staleKeys: live.staleConfigKeys } }),
        });
        if (live !== undefined && live.staleConfigKeys.length > 0) {
          emitNote(renderNotInEffect(live.staleConfigKeys, live));
        }
        return 0;
      }
      // A single setting answers with the bare value and has to keep doing so, so
      // the provenance goes to stderr rather than into a wrapper object that would
      // break every caller reading the value it asked for.
      emitJson(result);
      emitNote(renderConfigOrigin(key, configOrigins(projectDir, [key]).get(key)!, files));
      if (live !== undefined && live.staleConfigKeys.includes(key)) {
        emitNote(renderNotInEffect([key], live));
      }
      return 0;
    }
    if (action === 'list') {
      const fields = configFields(projectDir);
      if (asJson) {
        emitJson(Object.fromEntries(fields));
      } else {
        for (const [key, spec] of fields) {
          emitLine(`${key}  (${spec.type})${spec.description ? `\n    ${spec.description}` : ''}`);
        }
      }
      return 0;
    }
    throw new CliError(
      { code: 'usage', message: 'usage: pied config get|set|list [...]' },
      2,
    );
  }

  if (cmd === 'install' || cmd === 'uninstall') {
    // Daemon-free, and deliberately a command rather than something `doctor`
    // offers to do: it writes outside the project, which is the user's call.
    const dir = values['dir'] ? String(values['dir']) : defaultInstallDir();
    if (dir === undefined) {
      throw new CliError({
        code: 'install.noDir',
        message: 'could not find npm\u2019s global bin directory',
        hint: 'Pass one that is on your PATH: `pied install --dir <path>`.',
      });
    }
    if (cmd === 'uninstall') {
      const removed = uninstall(dir);
      if (asJson) emitJson({ ok: true, removed });
      else if (removed.length === 0) emitLine(`nothing of ours in ${dir}`);
      else for (const f of removed) emitLine(`removed ${f}`);
      return 0;
    }
    const result = install(dir, values['home'] ? resolve(String(values['home'])) : undefined);
    if (asJson) {
      emitJson(result);
      return 0;
    }
    for (const f of result.written) emitLine(`wrote ${f}`);
    emitLine('');
    emitLine('It points at this checkout, so a rebuild is picked up and a move breaks it.');
    if (!result.onPath) {
      // Saying "installed" about a directory PATH never looks at would be a lie
      // the user only discovers later.
      emitLine('');
      emitLine(`${result.dir} is not on your PATH — add it, or rerun with --dir.`);
    }
    return 0;
  }

  if (cmd === 'project') {
    // Daemon-free on purpose: the point of this command is to see and repair
    // the list that decides which daemons a surface goes looking for.
    const action = positionals[1] ?? 'list';
    if (action === 'list') {
      const projects = listProjects();
      if (asJson) {
        emitJson(projects);
      } else if (projects.length === 0) {
        emitLine('no projects yet');
        emitLine('A directory is registered the first time a pied command runs a daemon in it.');
      } else {
        for (const p of projects) {
          emitLine(`${String(p.port).padEnd(6)} ${p.name.padEnd(20)} ${p.dir}`);
        }
      }
      return 0;
    }
    if (action === 'forget') {
      const target = resolve(positionals[2] ?? projectDir);
      if (!findProject(target)) {
        throw new CliError({
          code: 'project.unknown',
          message: `${target} is not a registered project`,
          hint: 'See them with `pied project list`.',
        });
      }
      forgetProject(target);
      // The event log stays where it is: forgetting is about this machine's
      // index, not about throwing away a project's history.
      if (asJson) emitJson({ ok: true, dir: target });
      else emitLine(`forgot ${target}  (its .pied/pied.sqlite is untouched)`);
      return 0;
    }
    throw new CliError({ code: 'usage', message: 'usage: pied project list|forget [dir]' }, 2);
  }

  if (cmd === 'logs') {
    // Daemon-free: the case you need this in is the daemon failing to start.
    const path = daemonLogFile();
    if (!existsSync(path)) {
      emitLine(`no daemon log yet (${path})`);
      emitLine('It is written when a command auto-starts the daemon in the background.');
      return 0;
    }
    const lines = Number.parseInt(String(values['lines'] ?? '80'), 10);
    const all = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    for (const line of all.slice(-Math.max(1, lines))) emitLine(line);
    return 0;
  }

  if (cmd === 'doctor') {
    // Deliberately daemon-free: this is the first thing run on a cold clone.
    const report = await runStandaloneDoctor(projectDir);
    if (asJson) emitJson(report);
    else emitLine(renderDoctor(report));
    return report.ok ? 0 : 3;
  }

  if (cmd === 'plugin') {
    const action = positionals[1];
    if (action === 'scaffold') {
      const kind = values['kind'];
      const id = values['id'];
      const out = values['out'];
      if (typeof kind !== 'string' || !['provider', 'vcs', 'extension'].includes(kind)) {
        throw new CliError(
          { code: 'usage', message: '--kind must be one of provider | vcs | extension' },
          2,
        );
      }
      if (typeof id !== 'string' || id.length === 0) {
        throw new CliError({ code: 'usage', message: '--id is required' }, 2);
      }
      if (typeof out !== 'string' || out.length === 0) {
        throw new CliError({ code: 'usage', message: '--out is required' }, 2);
      }
      const result = scaffold({
        kind: kind as PluginKind,
        id,
        outDir: resolve(out),
      });
      if (asJson) {
        emitJson(result);
      } else {
        for (const f of result.files) emitLine(`wrote ${f}`);
        emitLine('');
        emitLine('Next steps:');
        emitLine(`  cd "${resolve(out)}"`);
        emitLine('  npm install');
        emitLine('  npm run build');
        emitLine('  pied plugin validate .');
      }
      return 0;
    }
    if (action === 'validate') {
      const dir = positionals[2] ?? '.';
      // `validateAndLoad`, not `validatePlugin`. The static half checks the
      // manifest, the files and the apiVersion; only this one imports the
      // entry and looks at what it exports, which is what "contract
      // violations" means — a plugin missing `createAdapter` passes every
      // static check and fails the moment anything tries to load it.
      //
      // It runs the plugin's code to do that. That is a real cost and the
      // help says so: validating a directory you have not read executes what
      // is in it.
      const result = await validateAndLoad(resolve(dir));
      if (asJson) {
        emitJson(result);
      } else {
        emitLine(renderDoctor({ ok: result.ok, checks: result.checks }));
      }
      return result.ok ? 0 : 3;
    }
    // `list` requires the daemon because it shows runtime load status
    if (action !== 'list') {
      throw new CliError(
        { code: 'usage', message: 'usage: pied plugin list | scaffold | validate' },
        2,
      );
    }
    // Fall through to daemon-connected section for `list`
  }

  if (cmd === 'daemon') {
    const runtime = await createRuntime({ projectDir });
    const dir = webDir();
    const daemon = new Daemon({
      runtime,
      port,
      portExplicit: explicitPort !== undefined,
      ...(dir === undefined ? {} : { webDir: dir }),
    });
    const { host, port: bound } = await daemon.start();
    emitLine(`pied daemon on http://${host}:${bound}`);
    const shutdown = async (): Promise<void> => {
      await daemon.stop();
      await runtime.dispose();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    // `pied stop` answers over this socket and `Daemon.stop` terminates it, so the
    // two are ordered by nothing but the delay. Scheduled rather than awaited: the
    // reply has not been written yet when the bus calls this.
    runtime.onStopRequest(() => {
      setTimeout(() => void shutdown(), STOP_GRACE_MS);
    });
    await new Promise<never>(() => {}); // run until signalled
  }

  if (cmd === 'mcp') {
    // MCP server over stdio. Creates its own runtime — it does not talk to the
    // daemon, it is the daemon for its MCP client. This mirrors how the CLI's
    // daemon command works.
    if (asJson) {
      throw new CliError(
        {
          code: 'usage',
          message: '`pied mcp` speaks MCP over stdio; --json makes no sense here',
          hint: 'Use `pied status --json` for machine-readable status.',
        },
        2,
      );
    }
    const entry = mcpEntry();
    if (entry === undefined) {
      throw new CliError({
        code: 'mcp.notBuilt',
        message: 'the MCP server is not built',
        hint: 'Run `npm run build` at the repo root.',
      });
    }
    const runtime = await createRuntime({ projectDir });
    const mod = (await import(pathToFileURL(entry).href)) as {
      runMcpServer: (o: { bus: typeof runtime.bus; config: typeof runtime.config }) => Promise<void>;
    };
    await mod.runMcpServer({ bus: runtime.bus, config: runtime.config });
    await runtime.dispose();
    return 0;
  }

  if (cmd === 'tui') {
    // The one interactive command, and the only one that owns its own client —
    // it holds the socket open for as long as the user is looking at it.
    if (asJson) {
      throw new CliError(
        {
          code: 'usage',
          message: '`pied tui` is interactive and has no --json form',
          hint: 'Use `pied status --json` for a snapshot, or `pied attach` for the stream.',
        },
        2,
      );
    }
    // Without this an agent that runs `pied tui` in a pipe waits forever on a
    // keypress that can never arrive — the non-terminating loop the doctor fix
    // contract exists to prevent, in a different costume.
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new CliError(
        {
          code: 'tui.noTty',
          message: '`pied tui` needs a terminal, and this is not one',
          hint: 'Headless: `pied status --json` for a snapshot, `pied attach` to follow the log.',
        },
        2,
      );
    }
    const entry = tuiEntry();
    if (entry === undefined) {
      throw new CliError({
        code: 'tui.notBuilt',
        message: 'the TUI is not built',
        hint: 'Run `npm run build` at the repo root.',
      });
    }
    const mod = (await import(pathToFileURL(entry).href)) as {
      runTui: (o: { projectDir: string; port: number }) => Promise<number>;
    };
    return await mod.runTui({ projectDir, port });
  }

  // --- everything below talks to the daemon --------------------------------

  const client = new DaemonClient({
    port,
    projectDir,
    autoStart: values['no-start'] !== true && !NEVER_STARTS.has(cmd),
  });
  try {
    await client.connect();
  } catch (err) {
    // A `pied stop` that finds nothing has already got what it asked for, and an
    // unattended loop must not have to tell that apart from a failure. Every other
    // command genuinely needs the daemon it could not reach.
    if (cmd !== 'stop' || !(err instanceof CliError) || err.code !== 'daemon.down') throw err;
    if (asJson) emitJson({ ok: true, stopped: false, interrupted: [] });
    else emitLine('nothing to stop: no daemon is running for this project');
    return 0;
  }

  // The one place every daemon-talking command passes through, so the one place to
  // catch a person driving a daemon that predates their last build. On stderr, and
  // so past `--json | jq`; the TUI returned above and never reaches this, so its own
  // staleness line stays the only word there.
  const started = client.daemonStartedAt;
  if (started !== undefined && buildIsStale(started, newestBuildMtime())) {
    emitNote(renderStaleBuild(started, port));
  }

  try {
    switch (cmd) {
      case 'open': {
        const url = `http://127.0.0.1:${port}`;
        openBrowser(url);
        emitLine(url);
        return 0;
      }

      case 'events': {
        // One-shot dump that exits. `attach` is the streaming twin; a caller
        // that wants to read history and move on must not have to kill a pipe.
        const since = values['since'] ? Number.parseInt(String(values['since']), 10) : 0;
        const { events } = await client.execute({ type: 'query.events', sinceSeq: since });
        const only = values['agent'];
        // Composes with --since rather than replacing it: the two answer different
        // halves of "what has this agent done lately".
        const shown =
          typeof only === 'string' ? eventsForAgent(events, only) : events;
        if (asJson) emitJson(shown);
        else for (const e of shown) emitLine(JSON.stringify(e));
        // On stderr, so the dump stays a clean stream of JSONL either way. Without
        // it a mistyped id is indistinguishable from an agent that did nothing.
        if (typeof only === 'string' && shown.length === 0) {
          emitNote(`no events name agent ${only} (${events.length} event(s) searched)`);
        }
        return 0;
      }

      case 'attach': {
        const since = values['since'] ? Number.parseInt(String(values['since']), 10) : 0;
        await client.streamEvents(since, (e) => emitLine(JSON.stringify(e)));
        await new Promise<never>(() => {}); // stream until interrupted
        return 0;
      }

      case 'status': {
        const snapshot = await client.execute({ type: 'query.status' });
        // Filtered in both forms, not only the human one: the complaint this
        // answers was a script having to strip discarded agents out of the JSON
        // while five real ones were being watched. The shape is untouched and
        // `hiddenAgents` is additive, so a caller reading `agents[].state` sees no
        // difference, and `--all` is the old payload exactly.
        const shown = values['all'] === true ? snapshot.agents : activeAgents(snapshot.agents);
        const hidden = snapshot.agents.length - shown.length;
        if (asJson) emitJson({ ...snapshot, agents: shown, hiddenAgents: hidden });
        else emitLine(renderStatus({ ...snapshot, agents: shown }, hidden));
        return 0;
      }

      case 'stop': {
        const result = await client.execute({
          type: 'daemon.stop',
          ...(values['force'] === true ? { force: true } : {}),
        });
        // `stopped` rather than only `interrupted`: an empty list is the answer
        // both when there was nothing running and when a daemon with no live
        // agents was stopped, and a script has to be able to tell those apart.
        if (asJson) emitJson({ ok: true, stopped: true, interrupted: result.interrupted });
        else emitLine(renderStopped(result.interrupted, port));
        return 0;
      }

      case 'plan': {
        const request = positionals.slice(1).join(' ').trim() || String(values['task'] ?? '');
        if (request.length === 0) {
          throw new CliError(
            { code: 'usage', message: 'usage: pied plan "<what you want done>"' },
            2,
          );
        }
        const result = await client.execute({
          type: 'plan.request',
          request,
          ...(values['model'] === undefined ? {} : { model: String(values['model']) }),
          ...(values['fresh'] === true ? { fresh: true } : {}),
        });
        if (asJson) emitJson(result);
        else {
          // Which of the two happened is worth a word: a second `pied plan` in
          // the same project continues the first one rather than starting over,
          // and a script that assumed otherwise would be reading the wrong
          // agent's output.
          emitLine(`orchestrator ${result.agentId} is working on it`);
          emitLine('watch it with: pied status   (it may ask you something first)');
          emitLine('another `pied plan` continues this conversation; --fresh starts a new one');
        }
        return 0;
      }

      case 'dispatch': {
        const instruction = values['task'];
        if (typeof instruction !== 'string' || instruction.length === 0) {
          throw new CliError({ code: 'usage', message: '--task is required' }, 2);
        }
        const provider = String(values['provider'] ?? config.defaultProvider ?? 'claude');
        const model = values['model'] ?? config.defaultModel;
        const task: TaskSpec = {
          taskId: `t-${Date.now().toString(36)}`,
          title: String(values['title'] ?? instruction.slice(0, 60)),
          instruction,
          provider,
          ...(model === undefined ? {} : { model: String(model) }),
          ...(values['validate'] === undefined
            ? {}
            : { validateCommand: String(values['validate']) }),
        };
        const result = await client.execute({ type: 'agent.dispatch', task });
        if (asJson) emitJson(result);
        else emitLine(`dispatched ${result.agentId}`);
        return 0;
      }

      case 'propose': {
        const file = values['file'];
        if (typeof file !== 'string') {
          throw new CliError(
            {
              code: 'usage',
              message: '--file <plan.json> is required',
              // `pied schema protocol` was the old hint and has no task shape in
              // it, so following it cost a command and answered nothing.
              hint: 'Run `pied schema task` to see the shape of one task.',
            },
            2,
          );
        }
        const plan = readPlanFile(file);
        const result = await client.execute({
          type: 'plan.propose',
          tasks: plan.tasks,
          ...(plan.note === undefined ? {} : { note: plan.note }),
        });
        if (asJson) emitJson(result);
        else emitLine(`proposed ${result.planId} — approve with: pied approve-plan ${result.planId}`);
        return 0;
      }

      case 'approve-plan': {
        const planId = requireArg(positionals[1], 'planId');
        const result = await client.execute({ type: 'plan.approve', planId });
        if (asJson) emitJson(result);
        else emitLine(`dispatched ${result.agentIds.length} agent(s)`);
        return 0;
      }

      // Without this, a plan proposed from a file could only be dismissed from
      // a browser — and `pied propose --file` is the headless entry point.
      case 'reject-plan': {
        const planId = requireArg(positionals[1], 'planId');
        const reason = positionals[2];
        await client.execute({
          type: 'plan.reject',
          planId,
          ...(reason === undefined ? {} : { reason }),
        });
        if (asJson) emitJson({ ok: true });
        else emitLine(`rejected ${planId}`);
        return 0;
      }

      case 'answer': {
        const agentId = requireArg(positionals[1], 'agentId');
        const requestId = requireArg(positionals[2], 'requestId');
        const text = requireArg(positionals[3], 'text');
        await client.execute({ type: 'agent.answer', agentId, requestId, text });
        if (asJson) emitJson({ ok: true });
        return 0;
      }

      case 'allow':
      case 'deny': {
        const agentId = requireArg(positionals[1], 'agentId');
        const requestId = requireArg(positionals[2], 'requestId');
        await client.execute({
          type: 'agent.respondTool',
          agentId,
          requestId,
          decision: cmd === 'allow' ? 'approve' : 'deny',
          ...(positionals[3] === undefined ? {} : { message: positionals[3] }),
        });
        if (asJson) emitJson({ ok: true });
        return 0;
      }

      case 'diff': {
        const agentId = requireArg(positionals[1], 'agentId');
        const result = await client.execute({
          type: 'query.diff',
          agentId,
          ...(positionals[2] === undefined ? {} : { file: positionals[2] }),
        });
        if (asJson) emitJson(result);
        else emitLine(result.diff);
        return 0;
      }

      case 'approve': {
        const agentId = requireArg(positionals[1], 'agentId');
        const result = await client.execute({ type: 'publish.approve', agentId });
        if (asJson) emitJson(result);
        else emitLine(result.ok ? `published: ${result.detail}` : `publish failed: ${result.detail}`);
        return result.ok ? 0 : 1;
      }

      case 'confirm':
      case 'reject': {
        const approvalId = requireArg(positionals[1], 'approvalId');
        await client.execute({
          type: 'approval.resolve',
          approvalId,
          decision: cmd === 'confirm' ? 'approve' : 'deny',
        });
        if (asJson) emitJson({ ok: true });
        else emitLine(cmd === 'confirm' ? 'approved' : 'denied');
        return 0;
      }

      case 'validate': {
        const agentId = requireArg(positionals[1], 'agentId');
        const r = await client.execute({ type: 'agent.validate', agentId });
        if (asJson) emitJson(r);
        else emitLine(r.detail);
        return r.ok ? 0 : 1;
      }

      case 'rebase': {
        const agentId = requireArg(positionals[1], 'agentId');
        const r = await client.execute({ type: 'agent.rebase', agentId });
        if (asJson) emitJson(r);
        else emitLine(r.detail);
        return r.ok ? 0 : 1;
      }

      case 'park': {
        const agentId = requireArg(positionals[1], 'agentId');
        await client.execute({ type: 'agent.park', agentId });
        if (asJson) emitJson({ ok: true });
        else emitLine('parked. its workspace is still held — `pied resume` picks it back up.');
        return 0;
      }

      case 'resume': {
        const agentId = requireArg(positionals[1], 'agentId');
        await client.execute({ type: 'agent.resume', agentId });
        if (asJson) emitJson({ ok: true });
        else emitLine('resumed');
        return 0;
      }

      case 'discard': {
        const agentId = requireArg(positionals[1], 'agentId');
        await client.execute({ type: 'agent.discard', agentId });
        if (asJson) emitJson({ ok: true });
        return 0;
      }

      case 'vcs': {
        if (positionals[1] !== 'setup') {
          throw new CliError({ code: 'usage', message: 'usage: pied vcs setup' }, 2);
        }
        emitLine('provisioning… a first Perforce sync can take a while.');
        const result = await client.execute({ type: 'vcs.setup' });
        if (asJson) emitJson(result);
        else {
          for (const s of result.steps) emitLine(`${s.ok ? 'ok  ' : 'FAIL'}  ${s.label}  ${s.detail}`);
          emitLine(result.ok ? 'setup complete' : 'setup incomplete');
        }
        return result.ok ? 0 : 1;
      }

      case 'plugin': {
        // scaffold and validate are handled in the daemon-free section above;
        // only `list` reaches here
        const result = await client.execute({ type: 'plugin.list' });
        if (asJson) emitJson(result);
        else {
          for (const p of result.plugins) {
            emitLine(
              `${p.status === 'loaded' ? 'ok  ' : 'FAIL'}  ${p.id}  (${p.kind})  ${p.displayName}${
                p.reason ? `\n      ${p.reason}` : ''
              }`,
            );
          }
        }
        return 0;
      }

      default:
        throw new CliError({ code: 'usage', message: `unknown command "${cmd}"` }, 2);
    }
  } finally {
    client.close();
  }
}

/**
 * Read a hand-written plan, and refuse it here rather than at approval time.
 *
 * `JSON.parse` used to be the whole of this, cast to `TaskSpec[]` — so `{}` and
 * `{"tasks":[{}]}` both came back "proposed", with a plan id for work that could
 * never run. The parsing lives in core because `plan.propose` is reachable from
 * three surfaces and only one of them is this one; what belongs here is turning
 * its complaint into the `{code, message, hint}` every command answers with, and
 * saying which file it was about.
 */
function readPlanFile(file: string): PlanFile {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new CliError(
      {
        code: 'plan.unreadable',
        message: `cannot read ${resolve(file)}: ${err instanceof Error ? err.message : String(err)}`,
      },
      2,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new CliError(
      {
        code: 'plan.notJson',
        message: `${resolve(file)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
      2,
    );
  }
  try {
    return parsePlanFile(raw);
  } catch (err) {
    if (!(err instanceof PlanParseError)) throw err;
    throw new CliError(
      {
        code: 'plan.malformed',
        message: `${resolve(file)}: ${err.message}`,
        hint: 'Run `pied schema task` for the shape one task has to have.',
      },
      2,
    );
  }
}

function requireArg(v: string | undefined, name: string): string {
  if (v === undefined || v.length === 0) {
    throw new CliError({ code: 'usage', message: `<${name}> is required` }, 2);
  }
  return v;
}

// Set exitCode and let the loop drain rather than calling process.exit().
// Exiting while the WebSocket is mid-close trips a libuv assertion on Windows
// (`!(handle->flags & UV_HANDLE_CLOSING)`), which prints a crash over otherwise
// correct output. Long-running commands (`daemon`, `attach`) never resolve, so
// they are unaffected.
function asCliError(err: unknown): unknown {
  // Config edits report their own errors; wrap them so every surface emits the
  // same {code, message, hint} shape.
  if (err instanceof ConfigEditError) {
    return new CliError(
      { code: 'config.invalid', message: err.message, ...(err.hint === undefined ? {} : { hint: err.hint }) },
      2,
    );
  }
  return err;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.exitCode = emitError(asCliError(err));
  });
