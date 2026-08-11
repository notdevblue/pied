import type {
  AgentKind,
  AgentSnapshot,
  AgentState,
  DomainEvent,
  Origin,
  PlanSnapshot,
  StoredEvent,
  TaskSpec,
} from '@pied/shared';
import { STALE_ABLE, TERMINAL_STATES } from '@pied/shared';

/**
 * Fold the event log into current state.
 *
 * Pure and total: same events in, same world out. Replay never validates
 * transitions — validation happens once, at write time, in the state machine.
 * Re-checking here would make an old log un-replayable the day a rule changes.
 */

export interface AgentRecord {
  agentId: string;
  planId: string;
  spec: TaskSpec;
  kind: AgentKind;
  state: AgentState;
  workspaceId?: string;
  workspaceRoot?: string;
  workspaceHandle?: Record<string, string>;
  workspaceReleased: boolean;
  providerSessionId?: string;
  /** What the provider actually ran, once it says so. `spec.model` is the ask. */
  model?: string;
  changedFiles: string[];
  pending: PendingRequest[];
  /**
   * Messages the user sent that the provider has not been given yet.
   *
   * Folded from the log rather than held in the engine, so a restart between
   * "the user typed it" and "the session was told" still owes the message. An
   * in-memory queue would lose exactly the sentence somebody waited on.
   */
  queued: QueuedMessage[];
  /**
   * What the core's own run of `validateCommand` found, if it ran.
   *
   * Absent means unproven, which is not the same as failed — a task with no
   * validateCommand reaches review having demonstrated nothing, and a reviewer
   * should be able to tell those apart at a glance.
   */
  validation?: { ok: boolean; command: string };
  /**
   * What was published after this agent's last passing check, and how much of it
   * predates its last clean sync.
   *
   * Held here rather than in the engine because a warning that disappears on a
   * daemon restart is worse than no warning: the check really is older than the
   * work, and the only thing lost would be the sentence that said so. Both halves
   * are needed — a sync with no session to re-validate advances `synced` and
   * proves nothing, and a `pied validate` in an unsynced tree is a pass with an
   * even older basis than it looks.
   */
  staleBasis: { publishedBy: string[]; synced: number };
  review?: { summary: string; findings: { detail: string; file?: string }[] };
  lastError?: string;
}

export interface PendingRequest {
  requestId: string;
  kind: 'ask' | 'approve';
  text: string;
  options?: readonly string[];
}

export interface QueuedMessage {
  messageId: string;
  text: string;
}

export interface PlanRecord {
  planId: string;
  origin: Origin;
  tasks: readonly TaskSpec[];
  status: 'proposed' | 'approved' | 'rejected';
  note?: string;
}

export interface ApprovalRecord {
  approvalId: string;
  pluginId: string;
  title: string;
  detail: string;
  outboundTo?: string;
  requestedAt: string;
  resolved?: { approved: boolean };
}

export interface WorldState {
  readonly agents: Map<string, AgentRecord>;
  readonly plans: Map<string, PlanRecord>;
  readonly approvals: Map<string, ApprovalRecord>;
  /** Plugin id -> load outcome. */
  readonly plugins: Map<string, { kind: string; displayName: string; status: 'loaded' | 'failed'; reason?: string }>;
  lastSeq: number;
}

export function emptyWorld(): WorldState {
  return {
    agents: new Map(),
    plans: new Map(),
    approvals: new Map(),
    plugins: new Map(),
    lastSeq: 0,
  };
}

export function applyEvent(world: WorldState, stored: StoredEvent): WorldState {
  const e: DomainEvent = stored.event;
  world.lastSeq = Math.max(world.lastSeq, stored.seq);

  switch (e.type) {
    case 'plan.proposed':
      world.plans.set(e.planId, {
        planId: e.planId,
        origin: e.origin,
        tasks: e.tasks,
        status: 'proposed',
        ...(e.note === undefined ? {} : { note: e.note }),
      });
      break;

    case 'plan.approved': {
      const p = world.plans.get(e.planId);
      if (p) p.status = 'approved';
      break;
    }

    case 'plan.rejected': {
      const p = world.plans.get(e.planId);
      if (p) p.status = 'rejected';
      break;
    }

    case 'agent.created':
      world.agents.set(e.agentId, {
        agentId: e.agentId,
        planId: e.planId,
        spec: e.spec,
        // Absent in logs written before orchestrator support existed.
        kind: e.kind ?? 'worker',
        state: 'PLAN_PROPOSED',
        workspaceReleased: false,
        changedFiles: [],
        pending: [],
        queued: [],
        staleBasis: { publishedBy: [], synced: 0 },
      });
      break;

    case 'agent.state': {
      const a = world.agents.get(e.agentId);
      if (!a) break;
      a.state = e.to;
      // A request lives on the promise its session returned from `canUseTool`.
      // Once the session is gone there is nobody left to answer it, so it is
      // not pending — it is unanswerable. The engine records an explicit denial
      // for these now, but logs written before it did would otherwise replay a
      // discarded agent still advertising four permission prompts.
      if (TERMINAL_STATES.includes(e.to) || e.to === 'ORPHANED' || e.to === 'PARKED') {
        a.pending = [];
      }
      // `queued` is deliberately not cleared with it. A dead requestId is worse
      // than useless — a surface offering it hands back a prompt that resolves
      // nothing — but an undelivered message is not something the user answers,
      // it is something they are owed. Dropping it here would make a discard
      // silently eat what somebody typed, and re-attaching an orphan can still
      // deliver it.
      break;
    }

    case 'agent.session': {
      const a = world.agents.get(e.agentId);
      if (a) {
        a.providerSessionId = e.providerSessionId;
        if (e.model !== undefined) a.model = e.model;
      }
      break;
    }

    case 'agent.ask': {
      const a = world.agents.get(e.agentId);
      if (a) {
        a.pending.push({
          requestId: e.requestId,
          kind: 'ask',
          text: e.question,
          ...(e.options === undefined ? {} : { options: e.options }),
        });
      }
      break;
    }

    case 'agent.approvalRequested': {
      const a = world.agents.get(e.agentId);
      if (a) {
        a.pending.push({
          requestId: e.requestId,
          kind: 'approve',
          text: `${e.tool} ${JSON.stringify(e.input)}`,
        });
      }
      break;
    }

    case 'agent.responded': {
      const a = world.agents.get(e.agentId);
      if (a) a.pending = a.pending.filter((p) => p.requestId !== e.requestId);
      break;
    }

    case 'agent.messageQueued': {
      const a = world.agents.get(e.agentId);
      if (a) a.queued.push({ messageId: e.messageId, text: e.text });
      break;
    }

    case 'agent.messageDelivered': {
      const a = world.agents.get(e.agentId);
      if (a) a.queued = a.queued.filter((m) => m.messageId !== e.messageId);
      break;
    }

    case 'agent.error': {
      const a = world.agents.get(e.agentId);
      if (a) a.lastError = e.message;
      break;
    }

    case 'workspace.acquired': {
      const a = world.agents.get(e.agentId);
      if (a) {
        a.workspaceId = e.workspaceId;
        a.workspaceRoot = e.root;
        a.workspaceHandle = { ...e.handle };
        a.workspaceReleased = false;
      }
      break;
    }

    case 'workspace.released': {
      const a = world.agents.get(e.agentId);
      if (a) a.workspaceReleased = true;
      break;
    }

    case 'workspace.synced': {
      const a = world.agents.get(e.agentId);
      // A merge that stopped at a conflict left the tree on neither base, so it
      // has taken nothing in. Advancing here would be the one lie this field
      // exists to prevent.
      if (a && !(e.conflicts && e.conflicts.length > 0)) {
        a.staleBasis.synced = a.staleBasis.publishedBy.length;
      }
      break;
    }

    // Every other unpublished agent is now behind, whether or not it touched one
    // of the same files. `findStaleAgents` decides who the core rebases itself;
    // this records the fact for everyone, because file overlap answers "will the
    // merge conflict" and not "is this still true".
    case 'publish.completed': {
      if (!e.ok) break;
      for (const a of world.agents.values()) {
        if (a.agentId === e.agentId) continue;
        if (!STALE_ABLE.includes(a.state)) continue;
        a.staleBasis.publishedBy.push(e.agentId);
      }
      break;
    }

    case 'publish.requested': {
      const a = world.agents.get(e.agentId);
      if (a) a.changedFiles = [...e.changedFiles];
      break;
    }

    case 'agent.reviewed': {
      const a = world.agents.get(e.agentId);
      if (a) a.review = { summary: e.summary, findings: e.findings.map((f) => ({ ...f })) };
      break;
    }

    case 'agent.validated': {
      const a = world.agents.get(e.agentId);
      // Cleared on `start`, deliberately: while a check is running, the last
      // run's verdict is not the answer to "has this been proven".
      if (a) {
        a.validation =
          e.phase === 'start' ? undefined : { ok: e.phase === 'ok', command: e.command };
      }
      // A pass clears only what the tree actually contained when it ran. The two
      // ways to get this wrong both end with a surface claiming more than
      // happened: clearing on the sync alone covers a rebase whose re-validation
      // never ran, and clearing on any pass at all covers a `pied validate` in a
      // tree that never took the publish in. Anything appended after the last
      // sync survives, and is still owed a run.
      if (a && e.phase === 'ok' && a.staleBasis.synced > 0) {
        a.staleBasis.publishedBy = a.staleBasis.publishedBy.slice(a.staleBasis.synced);
        a.staleBasis.synced = 0;
      }
      break;
    }

    case 'approval.requested':
      world.approvals.set(e.approvalId, {
        approvalId: e.approvalId,
        pluginId: e.pluginId,
        title: e.title,
        detail: e.detail,
        ...(e.outboundTo === undefined ? {} : { outboundTo: e.outboundTo }),
        requestedAt: stored.at,
      });
      break;

    case 'approval.resolved': {
      const a = world.approvals.get(e.approvalId);
      if (a) a.resolved = { approved: e.approved };
      break;
    }

    case 'plugin.loaded':
      world.plugins.set(e.pluginId, {
        kind: e.kind,
        displayName: e.displayName,
        status: 'loaded',
      });
      break;

    case 'plugin.failed':
      world.plugins.set(e.pluginId, {
        kind: 'unknown',
        displayName: e.pluginId,
        status: 'failed',
        reason: e.reason,
      });
      break;

    // Streaming output, tool traces and guard denials are history for the UI to
    // render; they add nothing to derived state.
    case 'daemon.started':
    case 'agent.output':
    case 'agent.tool':
    case 'guard.denied':
    case 'publish.approved':
      break;
  }

  return world;
}

export function replay(events: readonly StoredEvent[]): WorldState {
  const world = emptyWorld();
  for (const stored of events) applyEvent(world, stored);
  return world;
}

export function toAgentSnapshot(a: AgentRecord): AgentSnapshot {
  return {
    agentId: a.agentId,
    planId: a.planId,
    spec: a.spec,
    kind: a.kind,
    state: a.state,
    ...(a.workspaceRoot === undefined ? {} : { workspaceRoot: a.workspaceRoot }),
    ...(a.providerSessionId === undefined ? {} : { providerSessionId: a.providerSessionId }),
    ...(a.model === undefined ? {} : { model: a.model }),
    changedFiles: [...a.changedFiles],
    ...(a.validation === undefined ? {} : { validation: a.validation }),
    ...(a.staleBasis.publishedBy.length === 0
      ? {}
      : { staleBasis: { publishedBy: [...a.staleBasis.publishedBy], synced: a.staleBasis.synced } }),
    ...(a.review === undefined ? {} : { review: a.review }),
    pending: a.pending.map((p) => ({
      requestId: p.requestId,
      kind: p.kind,
      text: p.text,
      ...(p.options === undefined ? {} : { options: p.options }),
    })),
    queued: a.queued.map((m) => ({ messageId: m.messageId, text: m.text })),
  };
}

export function toPlanSnapshot(p: PlanRecord): PlanSnapshot {
  return {
    planId: p.planId,
    origin: p.origin,
    tasks: p.tasks,
    status: p.status,
    ...(p.note === undefined ? {} : { note: p.note }),
  };
}

export function pendingApprovals(world: WorldState): ApprovalRecord[] {
  return [...world.approvals.values()].filter((a) => a.resolved === undefined);
}

/** Workspaces still leased — the set that must survive a daemon restart. */
export function heldLeases(world: WorldState): AgentRecord[] {
  return [...world.agents.values()].filter((a) => a.workspaceId && !a.workspaceReleased);
}
