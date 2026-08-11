import { canTransition, STALE_ABLE } from '@pied/shared';
import type { AgentRecord } from '../projection.js';

/**
 * Whose merge the core rebases itself after a publish lands.
 *
 * Narrower than "who is now stale", and the distinction is the whole point. The
 * moment agent A's change is in, *every* other unpublished agent is working
 * against a tree that no longer exists; file intersection answers a different and
 * cheaper question — will the merge collide — and the core acts on that one alone
 * because acting on the first would mean re-running every agent's validation on
 * every publish, serialised, whether or not anything about it could have broken.
 *
 * So this is a proxy, and it has a known blind spot: two agents can be coupled
 * through a contract rather than a line. A function lost its fallback in one file
 * while its caller was rewritten to depend on that fallback in another — no path
 * in common, nothing returned here, both passed their own check on their own base,
 * and both reached approval. What catches that is a person reading the diff, so
 * the fact that a base moved is recorded for every agent (`AgentRecord.staleBasis`)
 * and shown at the approval gate, and `pied rebase <agentId>` spends the sync and
 * the validation run where somebody suspects it is needed.
 *
 * The state machine turns what this returns into NEEDS_REBASE -> REVALIDATING,
 * and it is also what bounds this: nothing is returned that cannot legally reach
 * NEEDS_REBASE. The core used to try anyway — `#safeTransition` swallowed the
 * refusal and the sync ran on regardless, so an agent whose session was mid-turn
 * had its worktree rebased under it with the log claiming nothing had happened.
 * The transition table decides once, here and in `Engine.rebase`, rather than a
 * second list of states that is free to drift from it.
 *
 * And that loop is calibrated for a VCS where publishing is submitting. Under
 * `vcs-p4` it is: the depot moves, so everyone else really is behind. Under
 * `vcs-git` a publish pushes `pied/<task>` and the base branch does not move
 * until a person merges the request — so the sync this triggers rebases onto a
 * base that has not changed, and B does not see A's work no matter how many times
 * it runs. That limit belongs to the automatic path, not to anything added here;
 * closing it would mean `syncLatest` reporting whether the base actually advanced,
 * which is a `WorkspaceProvider` change and so a breaking one for every plugin.
 * Until then a cleared `staleBasis` means "checked after the last sync", never
 * "checked against what was published".
 */

function normalize(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

export function intersects(a: readonly string[], b: readonly string[]): string[] {
  const set = new Set(a.map(normalize));
  const hits: string[] = [];
  for (const f of b) {
    if (set.has(normalize(f))) hits.push(f);
  }
  return hits;
}

export interface StaleAgent {
  readonly agentId: string;
  readonly files: readonly string[];
}

/**
 * @param publishedAgentId the agent that just landed — never returned
 * @param publishedFiles   files that agent changed
 * @param agents           every agent currently known
 */
export function findStaleAgents(
  publishedAgentId: string,
  publishedFiles: readonly string[],
  agents: Iterable<AgentRecord>,
): StaleAgent[] {
  const stale: StaleAgent[] = [];
  for (const a of agents) {
    if (a.agentId === publishedAgentId) continue;
    if (!STALE_ABLE.includes(a.state)) continue;
    // Two tests, and neither implies the other. `STALE_ABLE` asks whether this
    // agent still means to publish; this asks whether the state machine will let
    // its tree be moved. PUBLISHING can reach NEEDS_REBASE and is not stale-able,
    // because its own push is in flight; RUNNING is stale-able and cannot reach
    // it, because a live session is writing the tree.
    if (!canTransition(a.state, 'NEEDS_REBASE')) continue;
    const files = intersects(publishedFiles, a.changedFiles);
    if (files.length > 0) stale.push({ agentId: a.agentId, files });
  }
  return stale;
}
