import type { DoctorReport } from '@pied/plugin-api';
import type { StatusSnapshot } from '@pied/shared';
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

export function renderStatus(s: StatusSnapshot): string {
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

  lines.push('');
  if (s.agents.length === 0) {
    lines.push('no agents');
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
      lines.push(`    review:  pied diff ${a.agentId}`);
      lines.push(`    publish: pied approve ${a.agentId}`);
    }
    if (a.state === 'ORPHANED') {
      lines.push('    orphaned by a daemon restart; its workspace is still held');
      lines.push(`    review:  pied diff ${a.agentId}`);
      lines.push(`    drop:    pied discard ${a.agentId}`);
    }
  }
  return lines.join('\n');
}
