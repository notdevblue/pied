# Roadmap — the rest of Pied, run by Pied

Pied builds Pied now. Commit `cd59a81` is the first change it wrote: a fresh
worktree provisioned in six seconds, an edit, `npm run typecheck` actually
executed and passed, the real output reported, published after approval.

So the remaining work is written as **plans Pied can run**, not as a list for a
person to work through. The files in `plans/` are `pied propose --file` inputs.

```sh
# once per machine — an agent gets a checkout, not a buildable tree
pied config set workspace.setup "npm ci"

pied propose --file plans/phase4-ollama.json
pied approve-plan <planId>          # the human gate; MCP can never call this
pied status
pied reject-plan <planId> "not yet" # if you change your mind
```

Everything below is either **dispatchable** (Pied can do it) or **not**, with the
reason. That boundary is the same one `pied doctor` draws with
`automatable: false`, and it exists for the same reason: a machine should stop at
the edge of what it can honestly do rather than fake its way past it.

---

## Dispatchable

| Plan file | Tasks | Notes |
|---|---|---|
| `plans/phase4-ollama.json` | `provider-ollama-via-codex`, `provider-ollama` | Unblocked: `provider-codex` has landed, and via-codex is meant to be options on top of its adapter. |
| `plans/phase4-extensions.json` | `ext-url-fetch`, `ext-sentry`, `ext-slack-report`, `plugin scaffold`/`validate` | Four separate packages, so they can all run at once. |

**On overlap.** Tasks in the same plan collide on `package.json` and
`tsconfig.json` — every new package registers there. That is the expected path,
not a problem to design around: whichever publishes first puts **the others that
touched one of the same files** in `NEEDS_REBASE`, they sync, re-run their
`validateCommand`, and come back for approval. `expectedFiles` in each task names
those two files on purpose, so the overlap is visible before anything is
dispatched rather than at merge time.

The emphasis is the correction. This used to read as "the others", and the
implementation has always been the narrower thing — `findStaleAgents` compares
changed-file lists. The two come apart where it matters. Measured on a real
fan-out of five: one agent removed a fallback from a function, another was
rewritten to depend on that fallback, in a different file. No path in common, so
nobody was marked stale, both passed their own `validateCommand` on their own
base, and both reached approval reading "verified".

Widening the trigger to "every unpublished agent" was considered and refused.
Validations are serialised, so a fan-out of five would spend 4+3+2+1 whole test
suites per approval round — and on the one case anybody has actually observed it
would not have helped: the five patches were applied to one tree and the combined
build passed. Under `vcs-git` it is worse than unhelpful, because a publish pushes
`pied/<task>` and `syncLatest` rebases onto the base branch, so those runs would
be spent syncing onto a base that did not move. A certain cost against a benefit
nothing demonstrates.

So the boundary is drawn where `doctor` draws its own: the machine stops at what
it can honestly check, and says the rest out loud. The core still rebases the
file-overlap set by itself. Every other unpublished agent carries
`staleBasis` — what landed after its last passing check — which the approval
surface prints under the verdict, because "the build passes" and "the build passes
against what is published" are different claims and only a person reading two
diffs can close the gap. `pied rebase <agentId>` spends the sync and the
validation run for one agent, where somebody suspects coupling, rather than
spending all of them on every publish.

**On `--validate`.** Every task carries `npm run typecheck && npm test`. The
core runs it in the workspace when the turn ends, and nothing reaches
AWAITING_APPROVAL without it — a failure goes back to the agent twice before
the work is left for a person to look at. It reaches the agent's first prompt
too, so it can fix things before finishing, but that half is advice and the
other half is the check. Phase 3 shipped before it was: an agent watched
`npm run typecheck && npm test` fail, wrote a completion summary, and published
a package that did not compile.

---

## Not dispatchable — and why

These are not harder tasks. They need something an agent in a worktree cannot
have.

**Verification against a live daemon.** Mostly done now. Re-attach after a
restart was confirmed with two real Claude sessions: the daemon was killed
holding both, restarted, and both came back on their `providerSessionId` with
their dead requestIds withdrawn. Park and resume were exercised the same way.
What still cannot be done from inside a worktree is anything that requires
killing the daemon the agent runs under — so this stays a human's job, it is
just no longer unverified.

**Anything behind an interactive credential.** `glab mr create` has never
actually run; `codex login` and `p4 login` are browser or credential flows.
`doctor` marks these `automatable: false` and so do we.

**Looking at the browser, or at the terminal.** The web SPA renders correctly
today, but "does this read well" is not a thing an agent can answer. It is also
where the `approvals is undefined` crash came from — `vite build` does not
type-check, so the browser is the only place some faults appear.

`pied tui` **is** covered now, and it turned out to be the exception that proves
the rule. It runs under a pseudo terminal against a real daemon, with the screen
read back through a terminal emulator, so keystrokes, resize and the alternate
buffer are all checked the way a person exercises them. That test found four
defects on its first run that neither typechecking nor ink's test renderer could
see. What is still a person's job there: whether the colours are pleasant, and
whether the wording reads well.

The contrast work is honest about its limit: a 7:1 ratio cannot be computed
without knowing the terminal's background, so the palettes are measured against
a worst-case background per theme (#262626 dark, #ffffff light) and the tests
assert only what is checkable — that no frame contains SGR 2.

**The same trick is available to #35.** Re-attach after a daemon restart has been
the standing "not dispatchable" item because an agent cannot kill the daemon it
runs under — but a pty harness owns the daemon as a child process and can kill it
between two screenfuls. That leaves only the real Claude session as the missing
piece, which is a cost decision rather than a structural one.

**Anything that decides what Pied is for.** Whether autonomy mode should ever
default on, which model each provider should prefer, whether `p4` pool size 4 is
right. Those are the user's calls.

---

## Known gaps, not yet planned

Small, real, and each one found by using the thing rather than reading it.

- **Bash is not confined to the worktree, on purpose.** Edits are; Bash is the
  one tool that can reach outside, and the human answering its permission
  prompt is the whole boundary. Sandboxing it was considered and declined — the
  cost lands on every legitimate command an agent runs.
- **A `provider-codex` worker can push its own branch, and that is accepted.**
  `codex exec` has no pre-execution approval hook, so layers 1 and 2 are absent
  and layer 3 does not reach the agent's own shell. What a bare `git push`
  actually does was checked rather than assumed: an agent works in a worktree on
  `pied/<slug>` with no upstream, and `push.autoSetupRemote` creates
  `origin/pied/<slug>` — the same branch Pied would have published. Nothing
  reaches a default branch, and a person still approves the merge, so the
  decision is to live with it.
  What is *not* covered by that reasoning: an explicit refspec
  (`git push origin HEAD:master`) or a force push goes wherever it says, skips
  the merge request entirely, and nothing in Pied stops either.
  Branch protection was the obvious answer and this repository cannot have it —
  measured, not assumed: the protection and ruleset endpoints both return 403
  "Upgrade to GitHub Pro or make this repository public", and
  `git push --dry-run origin HEAD:master` reports the push would succeed. So
  there is no server-side net, and the only place left to put one is Pied.
- **Whether `codex exec --sandbox workspace-write` blocks network egress is
  unmeasured, and will stay that way.** It only mattered as a way to stop the
  push above, and the push above is accepted. Measuring it needs a
  `[permissions]` profile written into the user's `~/.codex/config.toml`, which
  is not a thing to do to answer a question nobody is asking any more. Until
  someone measures it the capability stays `none` — never claim a `sandbox` you
  have not verified.
- **A screened command costs 7–12 seconds, and the screener is on anyway.**
  Measured with `claude-haiku-4-5`: 11.7s and 7.2s against 7ms for a command
  the allow list matched. Almost all of it is session startup — the screener
  reuses `AgentAdapter.start`, so judging one line spawns a whole provider
  session. It is kept because the comparison is not 10s against 7ms, it is 10s
  against however long until somebody looks at the screen. The allow list is
  deliberately wide so the screener only sees the long tail: a new tool, an
  unfamiliar flag, the first `npx <something>` of a task.
  `autoAllow: ["*"]` would be wider still and would turn the screener off by
  leaving nothing `undecided` — `doctor` warns about exactly that pairing.
  Keeping it faster would mean a warm screening session, which would also let
  one judgement see the last one; that is the isolation the design leans on, so
  the trade is named and not made.
- **`agent.alwaysAsk` is absolute, so it cannot be narrowed again.** `npx *` in
  the exception list also stops `npx tsc --noEmit`, however specific the
  `autoAllow` entry is. Deliberate — an exception a longer pattern could beat
  is not an exception — but it means "this one form of a risky command is
  fine" is not expressible, and the choice is between prompting for all of them
  and letting the screener judge them.
- **`agent.autoAllow` is per-machine, not per-agent.** One list covers every
  agent in a project, so "this one may run the test suite unattended, that one
  may not" is not expressible. Fine while the list holds build and test
  commands; a problem the first time someone wants a wider list for one task.
- **Validations run one at a time, across every agent.** A `validateCommand`
  is usually a whole test suite and the core runs one per agent as its turn
  ends, so four agents meant four concurrent suites: three passed, one failed,
  a different test each time. `Engine` serialises them now. Not configurable;
  see AGENTS.md.
- **`pied validate <agentId>` exists because a verdict can be wrong about the
  machine.** An agent that spent its two automatic retries on a flaky test used
  to carry "did not pass" for good. Asking again resets the budget: those
  attempts stop an agent looping on its own build, they are not a quota on how
  often the truth may be checked.
- **The pty test is out of `npm test`, and that is a retreat.** Four fixes went
  in before this one — polls for sleeps, a settle condition a blank screen had
  satisfied, wider bounds, serialised validations — and it still lost when a
  daemon and four agent sessions shared the machine. It runs on demand
  (`npm run test:pty`) rather than on every agent's turn, because a slow render
  charged to an agent as a build failure is worse than a gap in what the gate
  covers. The gap is real: nothing now runs that test automatically, and it is
  the only thing that has ever caught a TUI defect.
- **A rebase after a publish brings in nothing, under git.** `publish` pushes
  `pied/<task>`; `syncLatest` rebases onto the base branch, which does not move
  until a person merges the request. So the whole `NEEDS_REBASE -> REVALIDATING`
  loop is calibrated for `vcs-p4`, where publishing is submitting and the depot
  really does move — and nothing said so until now. Pinned by a test rather than
  described, in `engine.integration.test.ts`: after a publish and a rebase, the
  published file is still absent from the other agent's tree. Closing it means
  `syncLatest` reporting whether the base advanced, which is a
  `WorkspaceProvider` change and so breaking for every plugin; until then a
  cleared `staleBasis` means "checked after the last sync", never "checked
  against what was published".
- **A restart leaves `NEEDS_REBASE` resting, and nothing retries the sync.**
  `#recoverAgents`'s revivable list does not include it, so a daemon killed
  between the transition and `syncLatest` returning leaves an agent there with no
  session, unrevived and unorphaned. `pied rebase <agentId>` is the way out, and
  it accepts that state for exactly this reason.
- **`RUNNING -> NEEDS_REBASE` is not in `ALLOWED_TRANSITIONS`**, so a running
  agent named by `findStaleAgents` never shows that state: `#safeTransition`
  logs the refusal at debug and `#rebase` proceeds anyway, landing it in
  `REVALIDATING`. The rebase happens, the reason for it is not on screen.
- **Merged `pied/*` branches accumulate**, locally and on the remote. There is no
  `pied prune`.
- **An `ORPHANED` agent cannot be handed to a fresh agent.** The workspace keeps
  its lease and the diff is readable, but the only exits are `pied discard` or
  finishing the work by hand.
- **Nothing prunes the project registry on its own.** `pied project forget`
  removes one by hand, but a deleted checkout keeps its row and its reserved
  port until somebody notices it is gone.
- **A project added in the TUI is not checked for anything.** The browser marks
  what looks like a repository, but `enter` registers whatever is highlighted;
  `pied doctor` is still where you find out it has no VCS.
- **`pied install` binds the command to one checkout.** The launcher holds an
  absolute path, so moving the repository breaks it and there is nothing that
  notices — `pied` simply stops working until it is run again.
- **A proposed plan has no expiry.** Reject it or it sits in `status` forever.
- **`pied propose --file` accepts a bare JSON array with no schema validation.**
  A typo in a field name is silently dropped rather than refused.
- **Both observers hold the whole event log in memory.** The web and the TUI
  each pull `query.events` from seq 0 and keep everything. Fine for a session,
  not for a TUI left open for a week.
- **Only the TUI notices a daemon older than the build.** It compares
  `startedAt` from `/health` against its own entry's mtime and says so; a CLI
  command talking to the same stale daemon gets the old plugins with nothing
  saying so.

---

## Where the state lives

`AGENTS.md` (and its identical copy `CLAUDE.md`) is the contract: four
invariants, the things that look wrong and are not, and the plugin rules. Read it
before changing anything here. This file is only the ordering.
