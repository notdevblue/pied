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
not a problem to design around: whichever publishes first puts the others in
`NEEDS_REBASE`, they sync, re-run their `validateCommand`, and come back for
approval. `expectedFiles` in each task names those two files on purpose, so the
overlap is visible before anything is dispatched rather than at merge time.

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
- **Nothing stops a `provider-codex` worker from pushing.** `codex exec` has
  no pre-execution approval hook, so layers 1 and 2 are both absent and layer 3
  — only the core calls `WorkspaceProvider.publish()` — does not reach the
  agent's own shell. `probe()` warns and the adapter reports each publish verb
  it watched go by, which is visibility, not a gate. Closing it needs either a
  sandbox that provably blocks egress or a codex release with a hook.
- **Whether `codex exec --sandbox workspace-write` blocks network egress is
  still unmeasured.** `codex sandbox` has a separate
  `--sandbox-state-disable-network` flag, which suggests it does not, but the
  subcommand needs a `[permissions]` profile in the user's `~/.codex/config.toml`
  to run at all, and writing to a user's codex config to answer a question is
  not a thing to do quietly. Until it is measured the capability stays `none`,
  which is the rule: never claim `sandbox` you have not verified.
- **A screened command costs 7–12 seconds.** Measured on a live run with
  `claude-haiku-4-5`: two screened commands took 11.7s and 7.2s, against 7ms
  for one the allow list matched. Almost all of it is session startup — the
  screener reuses `AgentAdapter.start`, so judging one line spawns a whole
  provider session. Keeping a warm session would amortise it and would also let
  one judgement see the last one, which is the isolation the screener depends
  on; that is the trade, and it has not been made.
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
- **The pty test is flaky under a full parallel run.** It owns a real daemon and
  a pseudo terminal, and loses the race for CPU against 28 other files roughly
  one run in three; alone it passes every time. Nothing is wrong with the code
  it tests, which is exactly why it should not stay this way.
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
