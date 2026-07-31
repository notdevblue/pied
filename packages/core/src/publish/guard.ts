import { isAbsolute, relative, resolve } from 'node:path';
import type { GuardPolicy } from '@pied/plugin-api';

/**
 * Layer 2 of the publish gate: deny publish verbs inside the worker's own session.
 *
 * Layer 1 is the provider's tool allow/deny list, which only sees a tool name and
 * therefore cannot catch `cd sub && git push`. Layer 3 is the fact that the core
 * process is the only thing that ever calls `WorkspaceProvider.publish()`. This
 * layer sits in between and inspects the whole command string.
 *
 * Each pattern is anchored to a single shell segment via `[^;|&\n]*`, so a
 * separator ends the match window and `cd sub && git push` is caught by the
 * second segment rather than needing the string to be split first.
 *
 * These patterns over-match slightly — `git log --grep push` is denied too. That
 * is the intended direction: a false deny is a visible, explainable annoyance,
 * while a false allow silently breaks the one invariant this design exists to
 * protect. The denial is written to the event log with the pattern that fired,
 * so the user can see exactly why.
 */

const SEGMENT = '[^;|&\\n]*';

export const DEFAULT_DENY_PATTERNS: readonly string[] = [
  `\\bgit\\b${SEGMENT}\\bpush\\b`,
  `\\bp4\\b${SEGMENT}\\bsubmit\\b`,
  `\\bp4\\b${SEGMENT}\\bshelve\\b`,
  `\\bgh\\b${SEGMENT}\\bpr\\b${SEGMENT}\\bcreate\\b`,
  `\\bgh\\b${SEGMENT}\\brelease\\b${SEGMENT}\\bcreate\\b`,
  `\\bglab\\b${SEGMENT}\\bmr\\b${SEGMENT}\\bcreate\\b`,
  `\\bnpm\\b${SEGMENT}\\bpublish\\b`,
  `\\bcargo\\b${SEGMENT}\\bpublish\\b`,
];

export function buildGuardPolicy(
  workspaceRoot: string,
  extraPatterns: readonly string[] = [],
): GuardPolicy {
  return {
    workspaceRoot: resolve(workspaceRoot),
    deniedCommandPatterns: [...DEFAULT_DENY_PATTERNS, ...extraPatterns],
    denyWritesOutsideWorkspace: true,
    readOnly: false,
  };
}

/**
 * Policy for a session that must not change anything.
 *
 * The orchestrator runs directly in the user's checkout — it has no worktree of
 * its own, because giving it one would mean it reads a copy of the project
 * rather than the project. That makes read-only enforcement the thing standing
 * between a planning mistake and an edit in the user's working tree.
 */
export function buildReadOnlyGuardPolicy(root: string): GuardPolicy {
  return {
    workspaceRoot: resolve(root),
    deniedCommandPatterns: [...DEFAULT_DENY_PATTERNS],
    denyWritesOutsideWorkspace: true,
    readOnly: true,
  };
}

export interface GuardVerdict {
  readonly denied: boolean;
  /** The pattern source that matched. Recorded in the event log. */
  readonly pattern?: string;
  readonly reason?: string;
}

const ALLOWED: GuardVerdict = { denied: false };

export function evaluateCommand(command: string, policy: GuardPolicy): GuardVerdict {
  for (const source of policy.deniedCommandPatterns) {
    let re: RegExp;
    try {
      re = new RegExp(source, 'i');
    } catch {
      // A malformed user-supplied pattern must not silently disable the guard.
      // Treat it as non-matching but keep checking the rest.
      continue;
    }
    if (re.test(command)) {
      return {
        denied: true,
        pattern: source,
        reason:
          'Publishing is gated on explicit user approval in Pied. ' +
          'Finish the change and report; the user will approve the push or submit.',
      };
    }
  }
  return ALLOWED;
}

export function isPathInside(root: string, candidate: string): boolean {
  const absRoot = resolve(root);
  const absPath = isAbsolute(candidate) ? resolve(candidate) : resolve(absRoot, candidate);
  const rel = relative(absRoot, absPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function evaluateWrite(path: string, policy: GuardPolicy): GuardVerdict {
  if (!policy.denyWritesOutsideWorkspace) return ALLOWED;
  if (isPathInside(policy.workspaceRoot, path)) return ALLOWED;
  return {
    denied: true,
    reason: `Writes are confined to this agent's workspace (${policy.workspaceRoot}).`,
  };
}
