import type { DoctorCheck } from './doctor.js';

export interface Workspace {
  /** Stable id assigned by the provider (branch name, client name, pool slot). */
  readonly id: string;
  /** Absolute path the agent works in. */
  readonly root: string;
  /** Pied task this workspace is leased to. */
  readonly taskId: string;
  /**
   * Provider-specific handle the core stores verbatim and hands back on later
   * calls — a git branch, a Perforce changelist number, a pool slot index.
   */
  readonly handle: Readonly<Record<string, string>>;
  /**
   * `true` when this root carries no build state from earlier work — a git
   * worktree that was just created, a pool slot used for the first time.
   *
   * A checkout is not a buildable tree: `node_modules`, a venv, `obj/`, and
   * anything else the VCS does not track are absent, so an agent dropped into a
   * fresh root cannot compile or test its own change. The core runs the
   * project's `workspace.setup` command when this is `true` and skips it when a
   * reused root already has that state — re-running `npm ci` on every dispatch
   * against a warm pool slot is pure waste.
   *
   * Report what you know by construction: did you create this directory, or
   * hand back one that already existed?
   */
  readonly fresh: boolean;
}

export interface PublishResult {
  readonly ok: boolean;
  /** Commit sha, changelist number, etc. */
  readonly ref?: string;
  readonly detail: string;
}

/**
 * `null` on both fields means unbounded — git can make worktrees all day. A
 * fixed pool (Perforce) reports real numbers, and the orchestrator feeds
 * `available` into plan proposals so a five-agent plan against four workspaces
 * says so up front instead of discovering it at dispatch.
 */
export interface WorkspaceCapacity {
  readonly available: number | null;
  readonly total: number | null;
}

/**
 * Why a workspace is being given back.
 *
 * There is deliberately no `crashed` or `restart` reason. Work that was never
 * published and was not explicitly discarded by the user MUST keep its lease so
 * the change can still be recovered — see the ORPHANED agent state.
 */
export type ReleaseReason = 'published' | 'discarded';

export interface SetupStep {
  readonly label: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface SetupResult {
  readonly ok: boolean;
  readonly steps: readonly SetupStep[];
}

export interface WorkspaceProvider {
  /**
   * One-time provisioning, for providers that need it.
   *
   * A Perforce pool has to create client workspaces and sync them once, which
   * on a game depot is tens of gigabytes and many minutes. Doing that lazily
   * inside the first `acquire` would make the first dispatch look hung, so it is
   * a separate step the user runs deliberately — `pied vcs setup`.
   *
   * Must be idempotent: running it twice finishes the job rather than starting
   * over.
   */
  setup?(): Promise<SetupResult>;
  capacity(): Promise<WorkspaceCapacity>;
  acquire(taskId: string): Promise<Workspace>;
  /** Paths relative to `workspace.root`, POSIX separators. */
  changedFiles(ws: Workspace): Promise<readonly string[]>;
  diff(ws: Workspace, file?: string): Promise<string>;
  /** Pull the latest upstream state. Unresolved paths come back in `conflicts`. */
  syncLatest(ws: Workspace): Promise<{ readonly conflicts: readonly string[] }>;
  /**
   * Push / submit. Called ONLY by the core's PublishGate after a human approval
   * event exists in the log. Never expose this to an LLM tool surface.
   */
  publish(ws: Workspace): Promise<PublishResult>;
  /** Must reject a `published` release when nothing was actually published. */
  release(ws: Workspace, reason: ReleaseReason): Promise<void>;
  /** Must not throw. */
  probe(): Promise<{ readonly available: boolean; readonly issues: readonly DoctorCheck[] }>;
}
