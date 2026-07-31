import type {
  AgentSnapshot,
  DomainEvent,
  PendingApproval,
  PlanSnapshot,
  RenderedLine,
  StatusSnapshot,
  StoredEvent,
} from '@pied/shared';
import { renderEvent } from '@pied/shared';
import type { ProjectView } from './fleet.js';

/**
 * Everything the TUI computes without a terminal attached.
 *
 * Selection, geometry and "what does enter do here" live in this file so they
 * can be tested without rendering. The components are meant to be dumb.
 */

export interface ProjectRow {
  readonly kind: 'project';
  readonly key: string;
  readonly project: ProjectView;
}
export interface GateApprovalRow {
  readonly kind: 'approval';
  readonly key: string;
  readonly project: ProjectView;
  readonly approval: PendingApproval;
}
export interface GatePlanRow {
  readonly kind: 'plan';
  readonly key: string;
  readonly project: ProjectView;
  readonly plan: PlanSnapshot;
}
export interface AgentRow {
  readonly kind: 'agent';
  readonly key: string;
  readonly project: ProjectView;
  readonly agent: AgentSnapshot;
}
export type Row = ProjectRow | GateApprovalRow | GatePlanRow | AgentRow;

/**
 * One cursor over gates, projects and agents alike.
 *
 * The gates stay visually separate at the top because they are the "nothing
 * happens until you act" items, but giving them their own keys would fall apart
 * the moment there are two of them — and with several projects there routinely
 * are. One list, one `enter`.
 *
 * Gates from every project are pooled and shown together: which project a
 * pending publish belongs to is a detail of the row, not a reason to make the
 * user go looking for it.
 */
export function buildRows(projects: readonly ProjectView[]): Row[] {
  const rows: Row[] = [];
  for (const project of projects) {
    for (const a of project.snapshot.approvals) {
      rows.push({
        kind: 'approval',
        key: `approval:${project.entry.dir}:${a.approvalId}`,
        project,
        approval: a,
      });
    }
  }
  for (const project of projects) {
    for (const p of project.snapshot.plans) {
      if (p.status !== 'proposed') continue;
      rows.push({ kind: 'plan', key: `plan:${project.entry.dir}:${p.planId}`, project, plan: p });
    }
  }
  for (const project of projects) {
    rows.push({ kind: 'project', key: `project:${project.entry.dir}`, project });
    if (project.collapsed) continue;
    for (const a of project.snapshot.agents) {
      rows.push({
        kind: 'agent',
        key: `agent:${project.entry.dir}:${a.agentId}`,
        project,
        agent: a,
      });
    }
  }
  return rows;
}

export function gateRows(rows: readonly Row[]): (GateApprovalRow | GatePlanRow)[] {
  return rows.filter((r): r is GateApprovalRow | GatePlanRow => r.kind === 'approval' || r.kind === 'plan');
}

/** Project headers and their agents, in rail order. */
export function railRows(rows: readonly Row[]): (ProjectRow | AgentRow)[] {
  return rows.filter((r): r is ProjectRow | AgentRow => r.kind === 'project' || r.kind === 'agent');
}

export function agentRows(rows: readonly Row[]): AgentRow[] {
  return rows.filter((r): r is AgentRow => r.kind === 'agent');
}

/**
 * Follow whoever needs a person, and otherwise leave the user alone.
 *
 * The agent half is the web's rule (`web/src/App.tsx`) on purpose — two
 * surfaces that focus different agents on identical state is a drift bug, not a
 * preference.
 */
export function initialCursor(rows: readonly Row[]): string | undefined {
  const gate = gateRows(rows)[0];
  if (gate) return gate.key;
  const agents = agentRows(rows);
  const needsUser =
    agents.find((r) => r.agent.pending.length > 0) ??
    agents.find((r) => r.agent.state === 'AWAITING_APPROVAL') ??
    agents[0];
  return (needsUser ?? rows[0])?.key;
}

/** Keep the current row if it still exists; only re-pick when it is gone. */
export function keepCursor(rows: readonly Row[], current: string | undefined): string | undefined {
  if (current !== undefined && rows.some((r) => r.key === current)) return current;
  return initialCursor(rows);
}

export function moveCursor(
  rows: readonly Row[],
  current: string | undefined,
  delta: 1 | -1,
): string | undefined {
  if (rows.length === 0) return undefined;
  const at = rows.findIndex((r) => r.key === current);
  if (at === -1) return rows[0]?.key;
  const next = Math.min(rows.length - 1, Math.max(0, at + delta));
  return rows[next]?.key;
}

/**
 * What `enter` does on the selected row.
 *
 * Every one of these except `answer` and `project` is a human gate, and each
 * opens a confirm overlay whose default focus is the safe choice. One stray
 * keystroke must not be able to push to a remote.
 */
export type Action =
  | { readonly kind: 'none' }
  | { readonly kind: 'connect'; readonly dir: string }
  | { readonly kind: 'collapse'; readonly dir: string }
  | { readonly kind: 'answer'; readonly dir: string; readonly agentId: string; readonly requestId: string }
  | { readonly kind: 'toolDecision'; readonly dir: string; readonly agentId: string; readonly requestId: string; readonly detail: string }
  | { readonly kind: 'publish'; readonly dir: string; readonly agentId: string }
  | { readonly kind: 'plan'; readonly dir: string; readonly planId: string }
  | { readonly kind: 'outbound'; readonly dir: string; readonly approvalId: string };

export function actionFor(row: Row | undefined): Action {
  if (!row) return { kind: 'none' };
  const dir = row.project.entry.dir;

  if (row.kind === 'project') {
    return row.project.status === 'connected'
      ? { kind: 'collapse', dir }
      : { kind: 'connect', dir };
  }
  if (row.kind === 'approval') return { kind: 'outbound', dir, approvalId: row.approval.approvalId };
  if (row.kind === 'plan') return { kind: 'plan', dir, planId: row.plan.planId };

  const a = row.agent;
  const pending = a.pending[0];
  if (pending) {
    return pending.kind === 'ask'
      ? { kind: 'answer', dir, agentId: a.agentId, requestId: pending.requestId }
      : {
          kind: 'toolDecision',
          dir,
          agentId: a.agentId,
          requestId: pending.requestId,
          detail: pending.text,
        };
  }
  if (a.state === 'AWAITING_APPROVAL') return { kind: 'publish', dir, agentId: a.agentId };
  return { kind: 'none' };
}

/** Interrupt is only offered where it means something, so a habitual esc is a no-op. */
export function canInterrupt(row: Row | undefined): boolean {
  return row?.kind === 'agent' && row.agent.state === 'RUNNING';
}

// --- geometry ---------------------------------------------------------------

export const NARROW_COLS = 80;

export function railWidth(cols: number): number {
  return Math.min(32, Math.max(24, Math.floor(cols * 0.3)));
}

export interface Geometry {
  readonly cols: number;
  readonly rows: number;
  /** 0 when the terminal is too narrow for a rail; a tab strip replaces it. */
  readonly rail: number;
  readonly detail: number;
  /** Height available to the body (rail + detail), at least 1. */
  readonly body: number;
  readonly showHints: boolean;
}

export function geometry(cols: number, rows: number, gates: number): Geometry {
  const narrow = cols < NARROW_COLS;
  const rail = narrow ? 0 : railWidth(cols);
  const showHints = rows >= 20;
  const chrome =
    1 + // header
    (gates > 0 ? gates + 1 : 0) +
    (narrow ? 1 : 0) + // the tab strip that stands in for the rail
    1 + // status or input
    (showHints ? 1 : 0);
  return {
    cols,
    rows,
    rail,
    // 1 column of separator between the two panes.
    detail: Math.max(20, cols - (rail === 0 ? 0 : rail + 1)),
    body: Math.max(1, rows - chrome),
    showHints,
  };
}

// --- transcript -------------------------------------------------------------

export function eventsForAgent(
  events: readonly StoredEvent<DomainEvent>[],
  agentId: string,
): StoredEvent<DomainEvent>[] {
  return events.filter((e) => 'agentId' in e.event && e.event.agentId === agentId);
}

/**
 * Pre-wrap rather than letting the renderer do it.
 *
 * The transcript is scrolled by slicing, so the number of lines has to be known
 * before anything is drawn. Wrapping at paint time would make every scroll
 * calculation off by however much the renderer decided to fold.
 */
export function wrap(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (paragraph.length <= width) {
      out.push(paragraph);
      continue;
    }
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (line.length === 0) {
        line = word;
      } else if (line.length + 1 + word.length <= width) {
        line = `${line} ${word}`;
      } else {
        out.push(line);
        line = word;
      }
      // A single token longer than the pane (a path, a hash) still has to break.
      while (line.length > width) {
        out.push(line.slice(0, width));
        line = line.slice(width);
      }
    }
    out.push(line);
  }
  return out;
}

export function transcriptLines(
  events: readonly StoredEvent<DomainEvent>[],
  width: number,
): RenderedLine[] {
  const out: RenderedLine[] = [];
  for (const stored of events) {
    const line = renderEvent(stored);
    if (!line) continue;
    for (const text of wrap(line.text, width)) out.push({ category: line.category, text });
  }
  return out;
}

/**
 * The block pinned to the bottom of the transcript.
 *
 * It sits next to the input rather than above the log because that is where the
 * answer gets typed. Scrolling up to find the question you are answering is the
 * one thing this pane must never require.
 */
export type Pinned =
  | { readonly kind: 'none' }
  | { readonly kind: 'question'; readonly text: string; readonly options: readonly string[] }
  | { readonly kind: 'permission'; readonly detail: string }
  | { readonly kind: 'publish'; readonly files: readonly string[] }
  | { readonly kind: 'notice'; readonly text: string };

const ORPHANED_NOTICE =
  'Lost its session when the daemon restarted and its provider cannot resume. The workspace is still held, so nothing is lost — review the diff, then discard it.';

export function pinnedFor(a: AgentSnapshot): Pinned {
  const pending = a.pending[0];
  if (pending) {
    return pending.kind === 'ask'
      ? { kind: 'question', text: pending.text, options: pending.options ?? [] }
      : { kind: 'permission', detail: pending.text };
  }
  if (a.state === 'AWAITING_APPROVAL') return { kind: 'publish', files: a.changedFiles };
  // Orphaning is about the session, not about what the agent was for — an
  // orchestrator can lose its session the same way a worker can.
  if (a.state === 'ORPHANED') return { kind: 'notice', text: ORPHANED_NOTICE };
  if (a.state === 'COMPLETED') {
    return {
      kind: 'notice',
      text:
        a.kind === 'orchestrator'
          ? 'Planning finished. The proposal is at the top — nothing runs until you approve it.'
          : 'Finished without changing any files, so there is nothing to publish.',
    };
  }
  return { kind: 'none' };
}

export interface PinnedView {
  readonly kind: Pinned['kind'];
  readonly bordered: boolean;
  readonly tone: 'attention' | 'accent';
  readonly title: string;
  readonly lines: readonly string[];
  /** Exactly what the component will draw, borders included. */
  readonly height: number;
}

/**
 * Lay the block out once and take the height from the result.
 *
 * The first cut of this predicted a height with one expression and drew the
 * rows with another. They disagreed by one, the pane overflowed its fixed
 * height, and yoga answered by silently dropping the top line of every block.
 * Counting what was actually produced is the fix; predicting it is the bug.
 */
export function pinnedView(p: Pinned, width: number, cap: number): PinnedView {
  const none: PinnedView = {
    kind: 'none',
    bordered: false,
    tone: 'attention',
    title: '',
    lines: [],
    height: 0,
  };
  if (p.kind === 'none' || cap <= 0) return none;

  if (p.kind === 'notice') {
    const lines = wrap(p.text, width).slice(0, cap);
    return { ...none, kind: 'notice', lines, height: lines.length };
  }

  // 3 = the two border rows and the block's own title.
  const budget = cap - 3;
  if (budget < 1) return none;
  const inner = Math.max(1, width - 4);

  if (p.kind === 'question') {
    const options =
      p.options.length > 0 ? [fit(p.options.map((o, i) => `${i + 1}) ${o}`).join('   '), inner)] : [];
    const body = wrap(p.text, inner).slice(0, Math.max(1, budget - options.length));
    const lines = [...body, ...options];
    return {
      kind: 'question',
      bordered: true,
      tone: 'attention',
      title: 'question',
      lines,
      height: lines.length + 3,
    };
  }

  if (p.kind === 'permission') {
    const lines = wrap(p.detail, inner).slice(0, Math.min(budget, 3));
    return {
      kind: 'permission',
      bordered: true,
      tone: 'attention',
      title: 'permission requested',
      lines,
      height: lines.length + 3,
    };
  }

  const note = 'Nothing has been pushed. enter → review and approve.';
  const files = p.files.slice(0, Math.max(1, budget - 1)).map((f) => fit(f, inner));
  const lines = [...files, fit(note, inner)];
  return {
    kind: 'publish',
    bordered: true,
    tone: 'accent',
    title: `ready to publish — ${p.files.length} file(s) changed`,
    lines,
    height: lines.length + 3,
  };
}

/** Trim to width with an ellipsis, so one long line cannot widen a pane. */
export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  return width <= 1 ? text.slice(0, width) : `${text.slice(0, width - 1)}…`;
}

export interface DetailLayout {
  readonly width: number;
  readonly pinned: PinnedView;
  readonly logHeight: number;
  readonly lines: readonly RenderedLine[];
}

/**
 * Computed once per frame in the app, not inside the pane.
 *
 * Paging needs to know how tall the log is and the pane needs to know where to
 * slice it. Working that out in two places is how the two end up disagreeing
 * about what a page is.
 */
export function detailLayout(
  agent: AgentSnapshot,
  events: readonly StoredEvent<DomainEvent>[],
  geo: Geometry,
): DetailLayout {
  const width = geo.detail - 1;
  const pinned = pinnedView(pinnedFor(agent), width, Math.floor(geo.body / 2));
  return {
    width,
    pinned,
    // 3 = title, meta, rule.
    logHeight: Math.max(1, geo.body - 3 - pinned.height),
    lines: transcriptLines(eventsForAgent(events, agent.agentId), width),
  };
}

/** `scroll` counts display lines above the bottom; 0 means following the tail. */
export function visibleSlice<T>(lines: readonly T[], height: number, scroll: number): readonly T[] {
  const end = Math.max(0, lines.length - scroll);
  return lines.slice(Math.max(0, end - height), end);
}

export function clampScroll(total: number, height: number, scroll: number): number {
  return Math.min(Math.max(0, total - height), Math.max(0, scroll));
}

/** Header summary: what is up, and how much of it wants you. */
export function fleetSummary(projects: readonly ProjectView[]): string {
  const live = projects.filter((p) => p.status === 'connected');
  const agents = live.reduce((n, p) => n + p.snapshot.agents.length, 0);
  const waiting = live.reduce(
    (n, p) =>
      n +
      p.snapshot.approvals.length +
      p.snapshot.plans.filter((x) => x.status === 'proposed').length +
      p.snapshot.agents.filter(
        (a) => a.pending.length > 0 || a.state === 'AWAITING_APPROVAL' || a.state === 'ORPHANED',
      ).length,
    0,
  );
  const parts = [`${live.length}/${projects.length} projects`, `${agents} agents`];
  if (waiting > 0) parts.push(`${waiting} waiting`);
  return parts.join(' · ');
}

const EMPTY_SNAPSHOT: StatusSnapshot = { agents: [], plans: [], approvals: [], capacity: null };

export function emptySnapshot(): StatusSnapshot {
  return EMPTY_SNAPSHOT;
}
