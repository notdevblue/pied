import type { AgentRecord } from '../projection.js';

/**
 * Who has to rebase after a publish lands.
 *
 * Ordering submits is only half the problem. The moment agent A's change is in,
 * every other agent that touched one of the same files is working against a
 * stale tree — it has to sync, resolve, and re-run its validation command before
 * its own publish means anything. This function answers "who is now stale", and
 * the state machine turns that into NEEDS_REBASE -> REVALIDATING.
 */

/** States where an agent still intends to publish and so can go stale. */
const STALE_ABLE = new Set([
  'RUNNING',
  'BLOCKED_ON_USER',
  'READY_FOR_REVIEW',
  'AWAITING_APPROVAL',
  'REVALIDATING',
  'ORPHANED',
]);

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
    if (!STALE_ABLE.has(a.state)) continue;
    const files = intersects(publishedFiles, a.changedFiles);
    if (files.length > 0) stale.push({ agentId: a.agentId, files });
  }
  return stale;
}
