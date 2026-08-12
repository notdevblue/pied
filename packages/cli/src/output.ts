import type { ConfigOrigin, LiveConfigState } from '@pied/core';
import type { DoctorReport } from '@pied/plugin-api';
import type {
  AgentSnapshot,
  AgentState,
  DomainEvent,
  InterruptedAgent,
  StatusSnapshot,
  StoredEvent,
} from '@pied/shared';
import { renderStaleBasis } from '@pied/shared';
import { CliError } from './client.js';

/**
 * stdout carries the payload, stderr carries everything else.
 *
 * `pied <cmd> --json | jq` has to work without filtering, so nothing
 * informational is ever written to stdout.
 */

export function emitJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function emitLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

/**
 * Advisory prose, on stderr, next to a payload on stdout.
 *
 * `pied config get <path> --json` answers with a bare value — there is no object
 * to hang "and the process acting on this has not seen it" on, and inventing one
 * would break every caller that reads the value it asked for. stderr is where
 * this repository already puts everything that is not the payload, so `| jq`
 * stays safe and a person still reads it.
 */
export function emitNote(text: string): void {
  process.stderr.write(`${text}\n`);
}

export function emitError(err: unknown): number {
  if (err instanceof CliError) {
    const payload = {
      ok: false,
      error: {
        code: err.code,
        message: err.message,
        ...(err.hint === undefined ? {} : { hint: err.hint }),
      },
    };
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    return err.exitCode;
  }
  process.stderr.write(
    `${JSON.stringify({
      ok: false,
      error: { code: 'internal', message: err instanceof Error ? err.message : String(err) },
    })}\n`,
  );
  return 1;
}

/**
 * Where a value came from, in words.
 *
 * The `default` case is the one this exists for. A batch of `plugins.gitlab.*`
 * settings a running daemon never picked up produced correct-looking merge
 * requests, because the values happened to match the defaults — so working
 * behaviour was read as proof the configuration had been applied. Saying "no
 * config file names this" makes that reading impossible.
 */
export function renderConfigOrigin(
  path: string,
  origin: ConfigOrigin,
  files: { readonly project: string; readonly machine: string },
): string {
  switch (origin) {
    case 'project':
      return `${path} is set in ${files.project}`;
    case 'machine':
      return `${path} is set in ${files.machine} — the machine layer; this project does not override it`;
    case 'default':
      return `${path} is the built-in default; no config file names it`;
    case 'unknown':
      return `${path}: a config layer could not be parsed, so where this value came from cannot be established`;
  }
}

/**
 * In the file, and not in the process that acts on it.
 *
 * Named for the distinction rather than for the mechanism: a user who has just
 * been told the write succeeded is about to act on that, and "written" and "in
 * effect" were the same sentence until a daemon started outliving an edit.
 */
export function renderNotInEffect(paths: readonly string[], live: LiveConfigState): string {
  const where = live.port === undefined ? '' : ` on port ${live.port}`;
  const since = live.startedAt === undefined ? '' : `, started ${live.startedAt},`;
  const which =
    paths.length === 1 ? `${paths[0]} is not part of it` : `${paths.join(', ')} are not part of it`;
  return (
    `not in effect: the pied process serving this project${where}${since} is running the configuration ` +
    `it was started with, and ${which}. Stop it with \`pied stop\` — the next pied command starts a ` +
    'new one on the current configuration.'
  );
}

/**
 * The daemon answering this command is older than the build on disk.
 *
 * The `config.stale` note's sibling, for code rather than configuration, and the
 * one an unaware person actually meets: `pied doctor` presupposes suspicion, but
 * this rides every ordinary command on stderr — where the rebuild-then-old-behaviour
 * trap ("the feature was never added") gets caught by someone who never thought to
 * look. On stderr so `--json | jq` stays clean.
 */
export function renderStaleBuild(startedAt: string, port: number): string {
  return (
    `stale build: the pied process on port ${port}, started ${startedAt}, booted before the build ` +
    'on disk — it is running older code than `npm run build` last produced. Stop it with `pied stop`; ' +
    'the next pied command starts a new one on the current build.'
  );
}

/**
 * What a stop cost, said before the user has to ask.
 *
 * The lease is the part worth stating outright. Invariant 3 holds through a
 * restart — nothing unpublished is dropped — so what was actually spent is a turn
 * per live session, and an agent whose provider cannot resume comes back as
 * ORPHANED rather than gone. `doctor`'s fix used to describe this as ORPHANED for
 * everyone, which is only true where resume is unavailable.
 */
export function renderStopped(interrupted: readonly InterruptedAgent[], port: number): string {
  const lines = [`stopped the pied process on port ${port}`];
  if (interrupted.length > 0) {
    lines.push('');
    lines.push(`${interrupted.length} agent(s) lost the turn they were in:`);
    for (const a of interrupted) lines.push(`  ${a.agentId}  ${a.state}  ${a.title}`);
    lines.push('');
    lines.push('Their workspaces are still held. The next pied command starts a new process,');
    lines.push('which re-attaches every agent its provider can resume and shows the rest as');
    lines.push('ORPHANED — `pied status` after it, and `pied diff <agentId>` to read the work.');
  } else {
    lines.push('The next pied command starts a new one, on the configuration on disk now.');
  }
  return lines.join('\n');
}

export function renderDoctor(report: DoctorReport): string {
  const lines: string[] = [];
  for (const c of report.checks) {
    const mark = c.status === 'pass' ? 'ok  ' : c.status === 'warn' ? 'warn' : 'FAIL';
    lines.push(`${mark}  ${c.id}  ${c.detail}`);
    if (c.fix) {
      const tag = c.fix.automatable ? 'fix' : 'fix (run this yourself)';
      lines.push(`      ${tag}: ${c.fix.command}`);
      if (c.fix.reason) lines.push(`      why: ${c.fix.reason}`);
    }
  }
  lines.push('');
  lines.push(report.ok ? 'doctor: ok' : 'doctor: failures present');
  return lines.join('\n');
}

/**
 * Which agents `pied status` shows unless asked for everything.
 *
 * Deliberately not `TERMINAL_STATES`, which is the obvious reuse and the wrong
 * one: FAILED is terminal and is exactly the signal this filter exists to stop
 * burying — it may still hold a workspace lease, and the only way out of it is a
 * person deciding. What is hidden is what is genuinely finished and holds nothing.
 *
 * IDLE stays visible although it reads as residue. It is a live session, and it is
 * the one the next `pied plan` continues rather than replaces — hiding it would
 * make "am I carrying on a conversation or starting a new one" unanswerable from
 * the default view.
 */
const FINISHED: readonly AgentState[] = ['PUBLISHED', 'COMPLETED', 'DISCARDED'];

export function activeAgents(agents: readonly AgentSnapshot[]): readonly AgentSnapshot[] {
  return agents.filter((a) => !FINISHED.includes(a.state));
}

/**
 * Every event that names one agent.
 *
 * Filtered here rather than in `query.events`: a fold over the log is what the
 * daemon serves and what a replay depends on, and one surface's convenience is not
 * a reason to give the log a query language. Watching five agents at once meant
 * piping the whole dump through python to get one agent's story out of it.
 */
export function eventsForAgent(
  events: readonly StoredEvent<DomainEvent>[],
  agentId: string,
): readonly StoredEvent<DomainEvent>[] {
  return events.filter((e) => (e.event as { agentId?: unknown }).agentId === agentId);
}

/**
 * `s.agents` is what to draw, and `hidden` is what was left out of it.
 *
 * Counted rather than inferred: the renderer must not be able to disagree with the
 * `--json` payload about how many agents there are, and a reader has to be told
 * that the list is not the whole list — a default view that quietly omits things
 * is how "the discarded ones are gone" becomes "the failed one is gone too".
 */
export function renderStatus(s: StatusSnapshot, hidden = 0): string {
  const lines: string[] = [];
  if (s.capacity) {
    const { available, total } = s.capacity;
    lines.push(
      `workspaces: ${total === null ? 'unbounded' : `${available ?? '?'} of ${total} free`}`,
    );
  }

  if (s.approvals.length > 0) {
    lines.push('');
    lines.push('waiting on you before anything leaves this machine:');
    for (const a of s.approvals) {
      lines.push(`  ${a.approvalId}  ${a.title}  [${a.pluginId}]`);
      if (a.outboundTo) lines.push(`    sends to: ${a.outboundTo}`);
      lines.push(`    ${a.detail}`);
      lines.push(`    pied confirm ${a.approvalId}  |  pied reject ${a.approvalId}`);
    }
  }

  const proposed = s.plans.filter((p) => p.status === 'proposed');
  if (proposed.length > 0) {
    lines.push('');
    lines.push('plans awaiting approval:');
    for (const p of proposed) {
      lines.push(`  ${p.planId}  (${p.tasks.length} task(s), from ${p.origin})`);
      for (const t of p.tasks) lines.push(`    - ${t.title}  [${t.provider}]`);
      lines.push(`    approve: pied approve-plan ${p.planId}`);
    }
  }

  const finished =
    hidden === 0
      ? undefined
      : `${hidden} finished agent(s) hidden (published, completed or discarded) — pied status --all`;

  lines.push('');
  if (s.agents.length === 0) {
    lines.push(hidden === 0 ? 'no agents' : 'no active agents');
    if (finished) lines.push(finished);
    return lines.join('\n');
  }
  lines.push('agents:');
  for (const a of s.agents) {
    const tag = a.kind === 'orchestrator' ? ' [orchestrator]' : '';
    lines.push(`  ${a.agentId}  ${a.state}${tag}  ${a.spec.title}`);
    for (const p of a.pending) {
      lines.push(`    ${p.kind === 'ask' ? 'question' : 'permission'}: ${p.text}`);
      lines.push(
        p.kind === 'ask'
          ? `    answer:  pied answer ${a.agentId} ${p.requestId} "<text>"`
          : `    decide:  pied allow ${a.agentId} ${p.requestId}  |  pied deny ${a.agentId} ${p.requestId}`,
      );
    }
    if (a.state === 'AWAITING_APPROVAL') {
      lines.push(`    ${a.changedFiles.length} file(s) changed`);
      lines.push(
        a.validation === undefined
          ? '    unproven: nothing has been run on this'
          : a.validation.ok
            ? `    verified: ${a.validation.command} passed`
            : `    DID NOT PASS: ${a.validation.command}`,
      );
      // The qualifier on that verdict, and the one thing here a person cannot work
      // out from the diff in front of them: which tree it was true on.
      if (a.staleBasis) lines.push(`    ${renderStaleBasis(a.staleBasis)}`);
      lines.push(`    review:  pied diff ${a.agentId}`);
      if (a.staleBasis) lines.push(`    sync:    pied rebase ${a.agentId}`);
      lines.push(`    publish: pied approve ${a.agentId}`);
    }
    if (a.state === 'ORPHANED') {
      lines.push('    orphaned by a daemon restart; its workspace is still held');
      lines.push(`    review:  pied diff ${a.agentId}`);
      lines.push(`    drop:    pied discard ${a.agentId}`);
    }
  }
  if (finished) {
    lines.push('');
    lines.push(finished);
  }
  return lines.join('\n');
}
