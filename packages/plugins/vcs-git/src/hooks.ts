import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * A `pre-push` hook that keeps an agent's pushes on its own branch.
 *
 * Why this exists, and what it is not. Publishing is gated three ways for a
 * provider that can be gated: a tool deny list, a pre-execution hook on the
 * command string, and the fact that only the core calls
 * `WorkspaceProvider.publish()`. `provider-codex` has none of the first two —
 * `codex exec` has no approval hook at all — so a worker on it can run
 * `git push` and nothing in Pied sees it in time.
 *
 * A bare `git push` from an agent worktree is harmless: the branch has no
 * upstream, so it lands on `<prefix><task>` and a person still merges it. The
 * case that is not harmless is an explicit refspec — `git push origin
 * HEAD:master` skips the merge request entirely. Branch protection would catch
 * that server-side, and this repository cannot have it: the protection and
 * ruleset endpoints both answer 403 "Upgrade to GitHub Pro or make this
 * repository public", and a dry-run push to master reports it would land.
 *
 * So the net goes here, which is the weakest of the three places it could go.
 * **`git push --no-verify` bypasses it**, and an agent that hits the refusal
 * can read the message and try exactly that. It is a speed bump against an
 * agent being helpful in the wrong direction, not a boundary against one trying
 * to get out. It is written down that way so nobody later mistakes it for the
 * latter and stops looking for a real gate.
 *
 * Scoped to linked worktrees, so the user's own pushes from their checkout are
 * untouched — the hook file is shared by every worktree, and `--git-dir` is how
 * it tells where it is running.
 */

const MARKER = '# pied: keep agent pushes on their own branch';

export function hookBody(branchPrefix: string): string {
  return `#!/bin/sh
${MARKER}
#
# Installed by Pied's git workspace provider. Applies only inside an agent
# worktree; your own pushes from the main checkout are not affected.
#
# Delete this file to remove it. \`--no-verify\` skips it, which is why this is
# a speed bump and not a gate.

case "$(git rev-parse --git-dir)" in
  */worktrees/*) ;;
  *) exit 0 ;;
esac

status=0
while read -r _local_ref _local_sha remote_ref _remote_sha; do
  case "$remote_ref" in
    refs/heads/${branchPrefix}*) ;;
    "") ;;
    *)
      echo "pied: refusing to push $remote_ref from an agent worktree." >&2
      echo "pied: an agent may only push its own ${branchPrefix}* branch; publishing" >&2
      echo "pied: anywhere else is a decision a person makes with \\\`pied approve\\\`." >&2
      status=1
      ;;
  esac
done
exit $status
`;
}

export type HookState = 'installed' | 'ours' | 'foreign';

/**
 * Put the hook in place, or report why it is not.
 *
 * A `pre-push` the user wrote themselves is never overwritten — losing
 * somebody's own hook to install a speed bump would be a bad trade, and the
 * doctor check says so instead.
 */
export async function ensurePrePushHook(
  gitCommonDir: string,
  branchPrefix: string,
): Promise<HookState> {
  const dir = join(gitCommonDir, 'hooks');
  const file = join(dir, 'pre-push');

  let existing: string | undefined;
  try {
    existing = await readFile(file, 'utf8');
  } catch {
    existing = undefined;
  }
  if (existing !== undefined && !existing.includes(MARKER)) return 'foreign';

  await mkdir(dir, { recursive: true });
  // Rewritten even when ours, so a changed branch prefix takes effect.
  await writeFile(file, hookBody(branchPrefix), { mode: 0o755 });
  return existing === undefined ? 'installed' : 'ours';
}
