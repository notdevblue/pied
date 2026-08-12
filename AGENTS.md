# Pied — notes for agents working on this repo

Pied is an orchestrator: it dispatches coding agents into isolated workspaces and
gates anything that leaves the machine behind a human approval. If you are an AI
working *on* Pied, read this first — several things here look like they could be
simplified and cannot be.

**`CLAUDE.md` and `AGENTS.md` are one document kept in two files, and an edit to
one is an edit to both.** Agent tools disagree about the name — Claude Code reads
`CLAUDE.md`, most of the others have settled on `AGENTS.md` — and none of them
reads the other, so a note that lands on one side is invisible to half the agents
working here. They drifted once, and the shape of the drift is the argument:
`provider-claude`'s stdout tap — why the provider spawns the CLI itself, and what
it does with a line that is not JSON — was written down on one side only, so one
tool knew there was a seam there and the other would have read the SDK's own
spawn as the whole story and simplified the tap away. The second cost is that a
diverged pair has no identifiable original: the only reason it was safe to throw
away the handful of lines that existed on one side alone was that somebody still
remembered which side had been revised. So change one, change the other, in the
same commit, and check it with `diff --strip-trailing-cr AGENTS.md CLAUDE.md` —
it prints nothing when they agree.

## Setup, unattended

```sh
npm install
npm run build            # tsc --build across the workspace, then the SPA
./pied doctor --json     # pied.cmd on PowerShell/cmd
```

`./pied` is a launcher committed at the repo root — it resolves the build
relative to itself, so it works from any directory and needs no install step.
Exit codes pass through, which is what makes `./pied doctor --json; echo $?`
usable in a script.

While iterating, `npm run dev` is `tsc --build --watch` and `npm run
build:node` skips the SPA — most of the wall clock and none of the work unless
the SPA is what changed. Neither reaches into a process that is already
running: the watch recompiles the dist, and the detached daemon keeps the
engine and plugins it booted with in memory. `npm run dev:daemon` closes that
gap — it is `node --watch packages/cli/dist/bin.js daemon`, which restarts the
daemon whenever a `.js` it loaded changes, so the second terminal picks up what
the first one built. Two terminals, no new dependency; a rebuilt SPA needs
neither, since the daemon reads it from disk per request (add `vite build
--watch` as a third if you want the browser to reload on save). The cost is
that every save restarts the daemon, so any in-flight agent turn dies — the
lease survives and `#recoverAgents` re-attaches, but this is a loop for
iterating on Pied, not for editing while a real fan-out runs; expect a burst of
restarts across one build, and a `pied` command run mid-restart can auto-start a
second daemon racing for the port. Outside the loop, `pied doctor`'s
`build.stale` and a stderr line on every command are what catch a daemon left
behind — see the staleness note further down. The watch is also the only thing
that answers the other direction, source edited but never built, which no
dist-against-`startedAt` check can see.

`doctor` is the entry point for setting this up without a human. The loop is:
run it, apply the fixes it lists, run it again, until `ok: true`.

A `fix.command` is always a command that *changes* something. Checks with no
corrective command carry no `fix` at all — a broken plugin, a `probe()` that
threw — and the whole answer is in `detail`. That is deliberate: handing out a
read-only command like `pied plugin list` as a fix would make the loop run
forever against an unchanged check, which is worse than a dead end.

**Stop at `automatable: false`.** Those fixes need a browser login, a credential,
or a decision that changes the project layout. Print the command for the user and
wait; do not run it on their behalf. That flag is the boundary of unattended
setup.

```sh
npm test                 # 481 tests, no network, no real model calls
```

`npm run test:pty` is separate, and deliberately not part of `npm test`. It
runs `pied tui` under a pseudo terminal against a real daemon and reads the
screen back through a terminal emulator, so it owns two processes and is the
only test whose result depends on how busy the machine is. That was a nuisance
until the core began running `validateCommand` for every agent, at which point
a slow render became a build failure charged to an agent that had not touched
the terminal and could not reproduce it. Run it yourself before merging a
change to that surface — it found four defects on its first run that neither
typechecking nor ink's test renderer could see. It still skips itself when the
pty prebuild is missing for a platform.

## The four invariants

These are what the design exists to protect. Breaking one is a defect even if
every test still passes — so if you find yourself editing around one, stop and
raise it instead.

1. **Nothing publishes without a human.** `git push` / `p4 submit` are executed
   by the core, in `Engine.approvePublish`, after a `publish.approved` event is
   durable. No LLM is on that call path. Three layers stand in front of it:
   the provider's deny list, a pre-execution hook that inspects whole command
   strings (`publish/guard.ts`), and the fact that only the core calls
   `WorkspaceProvider.publish()`.
2. **The MCP surface cannot hold a human gate.** `COMMAND_POLICY` in
   `packages/shared/src/commands.ts` is the only place this is decided. An
   external AI may propose work and answer questions; it may not approve a plan,
   approve a publish, or make a permission decision. There is no config flag that
   can grant it one.
3. **Unpublished work is never silently dropped.** A workspace lease is released
   only on `published` (verified against the remote) or an explicit `discarded`.
   A crash, a restart, or a cancel keeps the lease and surfaces the agent as
   `ORPHANED`.
4. **Every surface goes through `CommandBus`.** Web, CLI, and MCP marshal a
   `Command` and call `execute`. If behavior lives in a surface, it exists for
   that surface only — which is how a headless run and a browser run become two
   different products.

## Layout

```
packages/
  plugin-api/   the ONLY package a plugin may import. Changing it is a breaking change.
  shared/       command union, COMMAND_POLICY, domain events, agent states
  core/         event log, projection, plugin host, engine, bus, daemon, doctor
  cli/          pied ... — non-interactive and --json, except `pied tui`
  tui/          ink console for the terminal; the only surface spanning projects
  web/          React SPA served by the daemon; an observer that can come and go
  plugins/      bundled plugins, loaded by the same loader as user plugins
```

## Things that look wrong and are not

- **`vcs-git` writes a `pre-push` hook, and it is a speed bump, not a gate.**
  A worker on a provider that cannot be guarded — `codex` has no
  pre-execution hook at all — can run `git push` itself. A bare one is
  harmless: no upstream, so it lands on `<prefix><task>` and a person still
  merges. An explicit `git push origin HEAD:master` is not, and branch
  protection cannot catch it here — measured: the protection and ruleset
  endpoints both answer 403 on this plan, and a dry-run push to master reports
  it would land. So the net goes in the weakest of the three possible places.
  **`--no-verify` bypasses it**, and an agent that reads the refusal can read
  that too; it is written down so nobody mistakes it for a boundary and stops
  looking for a real one. Scoped to linked worktrees, so the user’s own pushes
  are untouched, and a `pre-push` somebody else wrote is never overwritten —
  `doctor` reports that instead.
- **`provider-codex` says `guard: 'none'` and means it — nothing stops a
  worker on it from pushing.** `codex exec` has no pre-execution approval hook,
  only `--sandbox`, which is a filesystem policy; whether it blocks network
  egress is unmeasured. The adapter used to emit `guardDenied` from the
  notification that a command had *started*, which every surface renders as
  `blocked: <command>` — so a push that succeeded was reported as blocked. It
  now says what actually happened, and `probe()` warns before a dispatch rather
  than after. Prefer `guard: 'native'` for work you have not read.
- **Everything codex is spawned through `run.ts`, never as `'codex'`.** On
  Windows the thing on PATH is a `.cmd` shim and Node will not run one — the
  same wall `install.ts` hit with npm. Every call site failed differently and
  none of them said so: `probe()` reported a working CLI as "not on PATH", the
  auth check reported unknown, the protocol drift test skipped itself green,
  and the provider could not start at all. Arguments go through as an array,
  because a worker's task is one of them.
- **A reviewer reads the diff before anyone is asked to publish, and it can
  never block.** `validateCommand` answers "did the command exit zero", and a
  dispatched agent showed how narrow that is: it added a 684-line package with
  152 lines of passing tests and never referenced it from the root
  `tsconfig.json`, so `tsc --build` skipped it, no `dist` was produced, the
  manifest pointed at a file that would never exist — and the check passed
  cleanly. Nothing that runs a command catches that; reading does.
  So `Engine.#review` runs a read-only session on the diff and writes
  `agent.reviewed`. No state depends on it. There is no verdict that stops the
  work and none that speeds it through, because the findings are judgements and
  a wrong one that blocked would cost a turn every time — and because an LLM
  gating a human's decision is the shape invariant 1 exists to refuse. Every
  failure is silent: no provider, no structured output, a timeout, an
  unreadable answer, and the work reaches review unannotated exactly as before.
  On by default, unlike every other switch, because it is the only one with no
  authority to misuse.
- **Validations are serialised across every agent, deliberately and not
  configurably.** A `validateCommand` is usually a whole test suite, and the
  core runs one per agent as its turn ends. Four at once produced three passes
  and one failure on this repository, a different test each time — which is
  the worst thing a validation can do, because it hands an agent a failure it
  did not cause, cannot reproduce, and spends both of its retries on. There is
  no flag to let them overlap: that would only be safe if the project's suite
  were concurrency-safe, which Pied cannot check and a user should not have to
  be right about to get a trustworthy answer.
- **The core runs `validateCommand`; the agent's report is not the check.**
  It used to be a sentence in the worker's prompt and nothing more, so
  `--validate` read like a gate and behaved like a suggestion — a worker ran
  `npm run typecheck && npm test`, watched it fail, wrote a completion summary,
  and published a package that does not compile. `Engine.#validate` runs it in
  the workspace, and nothing reaches AWAITING_APPROVAL without it. A failure
  goes back to the agent, twice, because the agent is what can fix it and each
  attempt is a whole turn; after that the work stays reviewable but cannot call
  itself ready. Validation happens *before* READY_FOR_REVIEW rather than after,
  or a UI says "ready" for as long as the build takes to fail. A task with no
  command is `unverified`, which is a third thing from passed and failed, and
  both the publish card and the web panel say which of the three it is.
- **The screener is a model deciding a permission, and the rules still bound
  it.** `agent.screen.enabled` lets a model answer the requests `applyRules`
  returns as `undecided` — never a chained, quoted or redirected command, never
  one the publish guard denied, never one named in `alwaysAsk`. So the sentence
  that was true before it existed is still true: *no chained command is ever run
  without a person.* Widening it to judge `cd x && y` would make a model the sole
  decider for exactly the shape an injected worker would reach for, and would
  trade away the only claim here checkable by reading a regex. Every exit that
  is not an explicit `allow` — timeout, crash, no provider, prose instead of a
  verdict — is an `ask`, so being wrong costs a prompt and not a command. Off by
  default, warned about by `doctor`, and each decision is in the log with the
  reason it gave.
- **`agent.alwaysAsk` beats `agent.autoAllow`, and nothing may reverse that.**
  Narrowing wins over widening, which is the only reason `autoAllow: ["*"]` is
  a sensible thing to write: let the ordinary work through, name the shapes
  worth stopping for. The order lives in one function returning one verdict
  (`applyRules`) rather than in helpers a caller could run out of sequence —
  an earlier shape hid the publish-guard check *inside* the allow-list match,
  so any second caller that skipped the allow list would have skipped the guard
  with it.
- **`agent.autoAllow` satisfies a `humanGate: true` command from config, and
  invariant 2 still holds.** That invariant is about granting an *origin* a gate
  it does not have — no flag lets MCP approve a publish, and none exists. This
  is the operator pre-committing their own decision about their own machine, and
  it is pre-committed in public: the request is logged, and the response is
  logged with `origin: 'system'` and the pattern that fired. `autoallow.ts`
  refuses anything but `Bash`, refuses any command containing shell syntax, and
  runs the layer-2 guard first — so no pattern, however broad, reaches a publish
  verb. `pied doctor` prints the list verbatim whenever it is not empty.
- **`workerTask` tells the agent about its own environment, and that is not
  prompt bloat.** Workers hedge — `cd "<workspace>" && …` and a trailing
  `2>&1` — because they cannot see that the cwd is already the workspace or that
  the Bash tool already returns stderr. Both hedges make a command chained or
  redirected, which `agent.autoAllow` never accepts, so between them they kept a
  standing permission from firing once across a real run. Fixing it here rather
  than in the guard is deliberate: rule 2 in `autoallow.ts` is what makes the
  feature safe, and `npm run build > ~/.ssh/authorized_keys` is what relaxing it
  would cost. The same note rides on a resume, because a resumed session is a
  new session and hedges identically.
- **`PARKED` is a separate state from `ORPHANED`** even though both mean "no
  live session, workspace still leased". ORPHANED says the session died and
  nobody chose that; reusing it for a deliberate stop would make the log claim
  an accident. `Engine.park` refuses when the provider cannot resume, because a
  parked agent that can never re-attach is a discard wearing a friendlier name.
- **`IDLE` is a fourth thing again: a live session with nothing pending.** The
  conversational orchestrator rests there. Not `BLOCKED_ON_USER` — every surface
  draws that as a question waiting to be answered (`theme.ts` gives it `?` and
  the needs-you tone), and there is no requestId here, so the log would be
  claiming a question exists. Not `COMPLETED`, which is terminal and holds no
  session. Absent from `PARKABLE` on purpose: park means "the lease is held and
  the work is intact", and the only agent that idles has no workspace and no work
  on disk. Present in `#recoverAgents`'s `revivable`, because leaving it out
  orphans the conversation on every restart — which is the behaviour the state
  was added to end.
- **A session is removed from `#sessions` *before* it is closed.** Closing ends
  the event stream, `#pump` reaches the end of it, and `#onStreamEnd` has to
  decide whether that was deliberate — the only thing it can go on is whether
  this is still the session on record. The other order leaves a window where
  `park`'s own close looks exactly like a provider dying: measured, not
  theorised, the agent went ORPHANED inside `park` and the PARKED transition that
  followed was rejected as illegal. `#closeSession` is the one way to do it.
- **`#onStreamEnd` asks the transition table whether ORPHANED is even the right
  answer.** `AWAITING_APPROVAL`, `READY_FOR_REVIEW` and `NEEDS_REBASE` have no
  ORPHANED edge, and that is information rather than an omission: at those points
  nothing is waiting on the session — the work is on disk and publishing is the
  core's own git call. Forcing it through would demote work that is ready into
  work that looks lost, and letting `#safeTransition` swallow the illegal
  transition would drop the one line saying where the session went. So it
  transitions where that is legal and logs where it is not.
- **`findStaleAgents` compares changed files, and that is a proxy, not the
  question.** After a publish every other unpublished agent is behind; file
  intersection answers whether the merge will collide. They came apart on a real
  fan-out: one agent removed a function's fallback, another was rewritten to
  depend on it, in a different file. Nothing intersected, nobody was marked stale,
  both passed their own `validateCommand`, both reached approval reading
  "verified". Widening the trigger was refused — validations are serialised, so
  five agents means 4+3+2+1 suites per round, and on the observed case a combined
  build passed anyway. The core still rebases the overlap set itself; `pied rebase
  <agentId>` spends one sync and one run where a person suspects coupling.
- **`STALE_ABLE` records wider than the core acts, and `ALLOWED_TRANSITIONS` is
  what decides the acting.** Every agent on that list is behind once somebody
  publishes, and `staleBasis` says so on the card each of them ends at. Whether
  the core also *moves the tree* is a different question: `findStaleAgents`
  intersects the list with the states that can legally reach NEEDS_REBASE. One
  test used to do both, and four of the six states could not reach it — so
  `#safeTransition` skipped the hop in silence while `#rebase` synced anyway,
  rebasing a worktree under a session that was mid-turn with nothing in the log
  saying it would. ORPHANED got the edge it should have had; RUNNING,
  BLOCKED_ON_USER and REVALIDATING did not, because a live session is writing that
  tree and its turn ends in its own validation regardless. `pied rebase` refuses
  them and says which of the two reasons applies.
- **`NEEDS_REBASE` is calibrated for a VCS where publishing is submitting, and
  `vcs-git` is not one.** `publish()` pushes `HEAD:refs/heads/pied/<slug>`;
  `syncLatest()` rebases onto `origin/<baseBranch>`, which does not move until a
  person merges the request. So the sync a publish triggers brings in none of the
  work it is a response to — measured, not reasoned: `engine.integration.test.ts`
  publishes one agent and rebases another, and the published file is still absent
  from its tree. Under `vcs-p4` a submit moves the depot and the same loop is
  exactly right. Fixing it means `syncLatest` reporting whether the base advanced,
  which is a `WorkspaceProvider` change and so breaking for every plugin — so what
  went in instead is a narrower claim: `staleBasis` says a check ran *before* work
  landed and *whether a sync came after*, never that a tree contains anything. An
  empty `staleBasis` means "checked after the last sync".
- **A message the daemon died holding is delivered by the re-attach.** Durability
  only means something if something recovers it; `#reattach` used to start the
  pump and stop, so a queued message survived the restart, stayed visible, and was
  never handed over. That is the whole point of writing it down, so the recovery
  path is where it gets paid.
- **`provider-claude` emits `done` per turn and never at stream end.** `done`
  ends a *turn*; the stream ending means the session is over. It used to push one
  more after its `for await` loop, which in streaming-input mode can only run
  when the session is already gone — so a conversation would have seen a
  duplicate turn completion, and a mid-turn SDK death would have been reported as
  a turn that finished. `plugin-api` says so now; the comment there claimed the
  stream ends after `done`, which stopped being true as soon as post-validation
  retries worked.
- **`#workspaces` is a cache and the projection is the record.** Reading only
  the map made a restarted daemon unable to find a lease it still held, so
  `discard` reported success and left the worktree behind. `#workspaceFor`
  re-acquires by task id — `WorkspaceProvider.acquire` is re-entrant for exactly
  this reason.
- **`daemon.stop` is not a `humanGate` and is still closed to MCP.** A gate here
  marks the irreversible and the outward-facing — a publish, a discard, an
  extension sending something off the machine — and a stop is none of them:
  invariant 3 keeps every lease, and a restart re-attaches whatever the provider
  can resume. What it spends is turns, which is the currency `agent.park` and
  `agent.resume` spend, and those are `humanGate: false` with `mcp` simply absent
  from `origins`. So it follows park's row rather than discard's, for park's
  reason at a larger size: a stop ends every live session at once, including
  agents an external AI has never heard of. There is deliberately no
  `configGated` entry, because the surface that would opt in is the one it is
  closed to. The old `config.stale` fix said an interrupted agent "surfaces as
  ORPHANED", which is only true where resume is unavailable — `provider-claude`
  declares `resume: true` and `#recoverAgents` re-attaches it, re-sending the
  task. The turn is lost either way; the work never is.
- **What a stop would interrupt is read from memory, never from a state.**
  `#sessions` and `#midFlight`, not PROVISIONING and PUBLISHING. Those states are
  durable, and PUBLISHING is absent from `#recoverAgents`'s `revivable` and has no
  ORPHANED edge — so a process killed mid-push leaves one set for good, and
  `stopPlan` reading it would refuse for ever over a push that ended when the
  process holding it did. `doctor`'s `config.stale` fix names `pied stop` and is
  `automatable: true`, so that is not a stale message: it is a command that can
  never succeed, which is the non-terminating loop the fix contract exists to
  prevent. Same rule as `#workspaces` being a cache — what is happening now is a
  fact about this process, not about the log.
- **`STOP_GRACE_MS` is a delay and cannot be an `await`.** `daemon.stop` answers
  over the socket `Daemon.stop` terminates, and `ws.send` only queues into it, so
  a handler that winds down inline replies by disconnecting. `DaemonClient` also
  settles whatever is waiting when the socket closes, from the other end — which
  is why the TUI's fire-and-forget `execute` calls need their `.catch`: an
  unhandled rejection there would take the terminal down at the moment it should
  be drawing "the daemon went away".
- **`engine.ts` never re-validates transitions on replay.** Validation happens
  once, at write time. Re-checking during replay would make an old log
  un-replayable the day a rule changes.
- **`eventlog.ts` swallows subscriber exceptions.** A broken UI socket must not
  roll back a durable write or stop other subscribers.
- **`eventlog.ts` loads `node:sqlite` through `createRequire`.** A static import
  gets rewritten to a bare `sqlite` specifier by bundlers whose builtin list
  predates it, and then fails to resolve.
- **The guard patterns over-match** (`git log --grep push` is denied). A false
  deny is visible and explainable; a false allow silently breaks invariant 1.
- **There are no projection tables in SQLite, only `events`.** A row that can be
  UPDATEd is a row that can disagree with a replay.
- **A pending outbound approval resolves to `false` on shutdown.** An approval
  nobody answered is not a yes, and leaving the promise unsettled would hang the
  extension instead.
- **`ext-gitlab` does not decide GitLab-ness from the hostname.** A self-hosted
  instance can be called anything, so it cross-checks the remote's host against
  `glab auth status` rather than looking for "gitlab" in the name.
- **The CLI sets `process.exitCode` instead of calling `process.exit()`.**
  Exiting mid-close trips a libuv assertion on Windows.
- **`provider-claude` refuses to start when `claude auth status` says signed
  out.** A session started without credentials does not fail — it waits, so the
  agent sat in RUNNING with no output for as long as anyone watched it. Only a
  definite `loggedIn: false` refuses: a CLI too old to know the subcommand
  answers "unknown", and being unable to check is not evidence of a problem.
  `probe()` used to claim authentication could not be checked without spending
  a request, which stopped being true when the CLI grew the subcommand.
- **`provider-claude` spawns the CLI itself, and the only reason is that
  something has to be watching stdout.** The SDK parses every stdout line as
  stream-json and throws the `JSON.parse` SyntaxError straight through the
  caller's `for await`, so one plain sentence on that pipe killed an agent with
  `Unexpected token 'C', "Claude con"... is not valid JSON` and nothing else —
  Node truncates the snippet to ten characters and the line itself existed
  nowhere, so nobody could say afterwards what the CLI had been trying to tell
  us. There is no stdout callback and no pluggable transport, so
  `spawnClaudeCodeProcess` is the seam and `spawn.ts` owns it: stdout goes
  through a tap on its way to the SDK. Two things move as a consequence —
  stderr is wired there rather than through `options.stderr`, which a custom
  spawn makes dead, and the SDK's `existsSync` pre-flight is gone, which is
  affordable only because nothing here sets `pathToClaudeCodeExecutable` and
  `probe()` reports a missing CLI before a dispatch anyway.
- **Only the lines stream-json would reject are kept, and they go to the daemon
  log rather than the event log.** Every assistant message, tool input and tool
  result on that stream is a JSON object, so skipping lines that start with `{`
  excludes the conversation — the part that can carry a token the agent happened
  to read — by construction rather than by a pattern. There is no redactor on
  purpose: a hand-written `sk-…|ghp_…|bearer` matcher misses most real secrets
  while looking like a boundary. Bounded at 2000 from the end, the same shape as
  the core's `tail` on a failed validation, and `tail` is copied into the plugin
  because `@pied/plugin-api` is the only thing a plugin may import.
- **A parse failure while a session is *starting* is reopened twice; one past
  that is not.** Measured, not theorised: five agents dispatched at once, one
  died on the first line of stdout, and re-dispatching the identical task
  straight afterwards worked — a transient contaminant on a stream that is only
  read once cost a whole agent. The budget is `MAX_VALIDATION_RETRIES`'s two, and
  running out still ends in FAILED, because a silent success would be worse than
  a bad answer. The line is the session id: emitting `session` is what makes the
  provider's id durable and re-attachable, so a new CLI process after that would
  leave the log naming a session that no longer exists and a restart re-attaching
  to the wrong one. Before it, nothing is claimed and nothing has been shown, so
  the task is simply asked again — which is why the outbox exists, and why it is
  cleared on `init`. A reopen is invisible to the core (there is no state for it
  and `AgentEvent` has no way to mention one) and loud in the daemon log, which
  is the whole trade: a retry that left no trace would be its own blind spot.
  The diagnostic is written on *every* parse failure, retried or not, because
  "what did it actually print" has to be answerable either way.
- **A running process does not pick up a rebuild, and now says so — on every
  surface, not just the TUI.** The TUI watches the mtime of its own entry, and
  the daemon reports `startedAt` on `/health`; either being older than the build
  on disk puts one line at the bottom of the screen. That signal was read only
  there, so a person driving the daemon from the CLI rebuilt and never heard —
  `pied doctor` now carries a `build.stale` check (a **fail** with a `pied stop`
  fix, the `config.stale` shape for code instead of config) and every
  daemon-talking command prints a stderr line when the daemon it reached predates
  the newest `.js` under the packages it loads. Both go through
  `stalebuild.ts`, which excludes `web` (the SPA is served from disk per request,
  so a rebuilt page is never stale) and `tui`/`mcp` (other processes). Only the
  standalone `pied doctor` fires it — the engine-internal `doctor()` knows neither
  a port nor its own boot time, so it has no `startedAt` to compare, exactly as it
  has none for `config.stale`. `npm run dev:daemon` makes the whole question moot
  while iterating. It exists because the alternative cost two rounds of "the
  feature was never added" — a long-running TUI was still drawing a header that
  had been deleted, and the only clue was that the string no longer existed in
  the source.
- **`pied install` writes a launcher instead of publishing a package.** Every
  package `@pied/cli` depends on is unpublished, so `npm i -g` has nothing to
  resolve. The launcher holds an absolute path into this checkout — which means
  a rebuild is picked up and a move breaks it, and why it prints where it wrote
  and warns when that directory is not on PATH. Saying "installed" about a
  directory PATH never looks at is a lie the user only discovers later.
- **The home path is remembered in `~/.piedrc`, the one file whose location is
  not configurable.** It cannot live in `PIED_HOME` — that is the thing it
  locates. Lookup is `PIED_HOME` → bootstrap → default, and the first-run screen
  does not offer to change the home while the variable is set, because writing a
  preference that the environment overrides is a lie about what took effect.
- **Config has three layers: defaults, then `PIED_HOME/config.json`, then the
  project.** The machine layer is what makes "pick a model once" mean once, and
  a project that disagrees wins — the same direction the plugin search path
  resolves in. `pied config set --machine` writes the middle one, and warnings
  say which layer a bad value came from.
- **A session never starts without a model, and the engine refuses rather than
  letting the provider pick.** Passing no model reads like "the sensible default"
  and is not one: measured on `provider-claude`, the SDK resolves
  `claude-opus-4-5-20251101` regardless of `~/.claude/settings.json`, regardless
  of `settingSources`, and regardless of which model is newest. Twenty agents on
  one machine ran that way and nobody knew until the usage report. `#modelFor` is
  the single place it resolves — `spec.model ?? config.defaultModel`, or an
  `EngineError` naming the command that fixes it. It will not guess the first
  entry a provider advertises, because choosing a model is choosing what it costs.
  Checked *before* anything is written (`approvePlan`, `requestPlan`): `#startAgent`
  is fire-and-forget, so the alternative was five agents that all fail. `doctor`
  reports the same gap as a **fail** for a headless setup, and the first-run screen
  has no "provider default" entry for the model — effort keeps its blank, because
  an unset effort costs nothing.
- **`agent.review.model` and `agent.screen.model` fall back to `defaultModel`.**
  They used to fall through to the provider's pick, which made the reviewer — on
  by default, one session per validated turn — the quietest way to spend money
  here.
- **`agent.session` carries the model the provider actually resolved.** `spec.model`
  is what was asked for; this is what ran, and when nothing was asked for it is the
  only place the answer exists. The SDK reports it on `init` and `provider-claude`
  used to drop it, so the log could not name the model that had been billed —
  finding out took an experiment after the fact.
- **Model is a picker, and the list comes from the providers.** `probe()` is
  where a provider advertises what it can run, so the UI asks for that list
  rather than carrying a copy that is wrong the first time a provider adds a
  model. A name nothing will honour is worse than a short list, so neither the
  first-run screen nor the composer offers a text box — a model outside the
  list goes in with `pied config set --machine defaultModel <name>`, and one
  already set that way stays selectable.
- **`PLAN_SCHEMA` and `pied propose --file` are two shapes and stay that way.**
  The first is a *model's* answer, and it carries no `taskId`, `provider` or
  `model` because the core fills those in — choosing a provider or a model is
  choosing what the work costs, and `codex` carries `guard: 'none'`, so that is
  not a decision to take from a reply. The second is a *person's* complete plan
  and names all four. Unifying them would hand one of those choices to whichever
  side did not have it. The bug was never that both existed; it was that nothing
  said so and nothing checked either — `--file` cast `JSON.parse` to `TaskSpec[]`,
  and `{}` and `{"tasks":[{}]}` both reported "proposed". Validation lives in
  `Engine.proposePlan` as well as the CLI, because MCP's `plan_propose` declares
  `tasks` as an array and nothing about what is in one.
- **The first-run questions live in the TUI, not in a new command.** The CLI's
  "every command is non-interactive except `pied tui`" survives a setup wizard
  only if the wizard is inside the exception. Everything it writes is also
  `pied config set --machine`, and the screen says so.
- **A port belongs to one project, enforced on read.** A daemon records the port
  it actually bound, which is not always the one it reserved, so two rows could
  end up claiming one number — and then the loser's next command reached the
  wrong daemon and got `daemon.otherProject`. Repaired when the registry is
  read rather than by a migration: the fix has to apply to files that already
  went wrong.
- **The daemon reports `projectDir` on `/health` and the client checks it.** One
  daemon serves one project, and that has not changed — what changed is that the
  port no longer has to be global. `PIED_HOME/projects.json` maps each project
  to a port, written by the daemon when it binds; the first project keeps 4517
  and later ones take the next free number. Before that everything defaulted to
  4517, so the second project on a machine could only be reached by hand-editing
  its config. A directory becomes a project the first time a command that
  opens a socket runs in it — claiming a port *is* the registration, so the
  commands that never need one (`schema`, `config`, `logs`, `doctor`,
  `project`) deliberately only read. Otherwise `pied schema config` run in a
  scratch folder would reserve 4517 for a place nobody works. The TUI can also
  add one by browsing to it, which registers without starting anything: ten
  added projects must not be ten node processes.
  The registry holds reservations, not claims about what is running:
  whether a daemon is up is answered by asking it and by nothing else, because a
  pid or a live flag in that file is a cache that goes stale the first time a
  process is killed.
- **The VCS check for a work command exists twice, in the engine and in the CLI.**
  `Engine.#requireClaimedProject` is the one that matters and the one that covers
  the browser and MCP. The CLI's copy runs before `resolvePort`, and that is the
  whole point: claiming a port *is* how a directory becomes a project, so by the
  time a daemon can answer the question it has already registered the folder,
  taken a number and written `.pied/pied.sqlite` into it. One `pied propose` in a
  scratch directory did exactly that, and `pied reject-plan <id>` back in the
  repository then answered `no plan`. Deleting either one leaves half the failure.
  Only `plan`, `propose` and `dispatch` are refused: `doctor` is what the error
  points at, and a command naming work that already exists — `approve`, `discard`,
  `diff`, `resume` — must keep working in a directory whose plugin stopped
  claiming it, which a moved `plugins.git.worktreeRoot` is.
- **`pied tui` holds one client per project; the core never learns there is more
  than one.** The cross-project view is assembled in the terminal. Teaching the
  daemon about several projects would mean a projectId on every event or a log
  per project, which reopens the replay model to buy a view.
- **The TUI has no nav mode, and offers no key it is not printing.** The input
  is always focused, so every single-letter command became a slash command and
  a gate card takes only `enter` — which opens a choice row that replaces the
  input, because that is the only arrangement where a letter can safely mean a
  choice. The first version gave the selected card `x`, `d` and the digits
  "while the input is empty", which quietly banned those characters from
  starting a sentence. A test now pins that a message may begin with any of
  them.
- **The TUI is tested through a pty, not only through ink's test renderer.**
  A fake client and a fake stdout check layout arithmetic and cannot check the
  product. The first pty run found four defects at once: agent ids rendered as
  truncated UUIDs where a name belonged, permission cards printing
  `JSON.stringify` of a whole tool input, a summary counting agents where it
  should have counted cards, and a discarded agent still advertising four
  unanswerable permission prompts.
- **A terminal agent's pending requests are cleared in the projection, not just
  by the engine.** A request lives on the promise its session returned from
  `canUseTool`; once the session is gone nobody can answer it. `#cancelPending`
  records an explicit denial going forward, but a log written before it existed
  would still replay a discarded agent holding live prompts, so the fold drops
  them too. That is a derivation rule, not transition validation — replay still
  never re-checks a transition.
- **The plan composer's arrows are split by axis, not by field.** `↑↓` change
  which field has focus and `←→` move inside the text, everywhere on that
  screen. It costs line-by-line movement in the request box — the cursor is an
  index into one string, so `←→` cross a newline like any other character — and
  buys arrows that mean one thing regardless of which box you are in.
- **A project's screen is a conversation, not a dashboard.** The feed carries
  what a person would say out loud — a request, a proposal, a question, a
  refusal, a publish — and every tool call and thinking block stays behind
  `/agents`. Four agents at once stay legible because most of what they do is
  not worth a line. Gate cards come from the snapshot and never from history,
  so an answered question leaves no dead card with live keys on it.
- **A dispatched worker is drawn as `⏺ Task(…)` with `⎿ …` under it, and
  attributed to whoever's plan called it.** Borrowed from Claude Code's subagent
  lines on purpose: it is the same relationship — something was called, it worked
  out of sight, one line came back. The old text was `dispatched` next to the
  worker's own name, which said who was working and never that the orchestrator
  was what called it. A `pied dispatch` is attributed to the user instead, because
  it was. Only `OUTCOME` states get the result glyph: an orphan or a rebase is
  still going, and a discard is what a person decided about the task rather than
  what the task came back with.
- **`/agents` is two panes, like the directory browser.** A list of names and
  states answers "which agents exist" and nothing about what any of them is
  doing, so the only way to find out was to open each one — four round trips to
  answer one question with four agents running. The right pane is the highlighted
  agent's own situation, in the same place the browser puts the contents of the
  folder under the cursor, and `agentSummary` is the one line at the top of it:
  the tool it is running now versus the last one it ran, which is the difference
  between working and hung. Arrows split by axis there (`↑↓` move, `→` steps in,
  `←` comes out) because that is what two panes and a cursor mean everywhere
  else. The state name comes back into the row below the width threshold, where
  there is no pane to carry it — a glyph is enough beside the full story and not
  enough alone. The pane is built as a flat array and clipped to the exact
  height, because its natural height is an agent's whole history and ink answers
  an overflowing box by dropping its top row.
- **One `listCursor` drives two lists, so it is clamped where it is read.** It
  used to be clamped once, to the project count, and then handed to the agent
  list as well: with one project registered, the agent cursor could not move at
  all. Neither list may clamp on the other's length.
- **A gate card is pinned under its own divider, not scrolled with the feed.**
  Inline, the one thing on screen that needed a decision looked exactly like
  everything the agents happened to say, and scrolled off as they said more.
  Only the selected card is drawn — pinning four would eat the conversation to
  show a queue the divider already counts — and it is drawn *unselected*,
  because nothing sits beside it to be distinguished from. Its keys moved to
  the footer: the card is clipped with a `…` on a short terminal, and a key
  hint that might not be on screen is worse than no hint. The footer also stops
  offering `⏎ decide` the moment there is text to send, since that is what the
  key would actually do.
- **The TUI never emits `dimColor`.** That is SGR 2 (faint), which many
  terminals draw at about half the foreground, and it was on every meta line,
  hint and notice — text a person has to read. Anything that must be read is
  drawn in the terminal's own foreground; what recedes uses a measured grey.
  Accents are hex rather than the 16 ANSI names, because a named colour is
  whatever the user's theme says it is and then no contrast claim can be made.
  Two palettes, chosen by `PIED_HOME/tui.json` (machine-wide, not per project —
  this surface shows several at once and could not pick one to believe).
- **`pied tui` is the one interactive command, and it adds no capability the
  non-interactive ones lack.** Every keystroke marshals a `Command` and calls the
  same bus over the same socket, identifying as `cli`. There is no `tui` origin:
  `Origin` encodes authority, not provenance, and a fourth human surface would be
  a fourth `COMMAND_POLICY` row free to drift from `web` and `cli`. `--json` exits
  2 and a non-TTY fails immediately, so the "every command has --json" promise
  stays true by construction rather than by exception.
- **`packages/tui` is resolved by file path, not imported as `@pied/tui`.** It
  depends on the CLI for the daemon client, so a dependency back would be a cycle
  — which npm tolerates and `tsc --build` does not. Same trick `webDir()` already
  uses, and it keeps ink out of every other command's module graph.
- **`renderEvent` lives in `@pied/shared`, which otherwise holds no rendering.**
  Two switches over `DomainEvent` means the next event type appears in one
  surface and silently vanishes from the other. It returns a semantic category;
  the web maps it to a CSS class and the TUI to a colour.
- **`feed.ts` is in `@pied/shared` for the same reason, and that is why the
  browser is a conversation too.** `buildFeed`, `agentSummary` and `describeTool`
  are all switches over `DomainEvent`; while they lived in `packages/tui` the web
  had its own answer — a rail of tabs and a log per agent, the dashboard the
  terminal had already replaced for answering "what is the state of everything"
  and nothing about what to do next. Both surfaces now render one model: the same
  conversation, the same gates, the same `⏺ Task(…)` line. What differs is only
  what a mouse and a keyboard can each do with it — the browser draws every open
  gate because it can click any of them, the terminal draws the selected one
  because it has one cursor.
- **`pied status` hides three states, and `TERMINAL_STATES` is the wrong list.**
  PUBLISHED, COMPLETED and DISCARDED are finished and hold nothing. FAILED is
  terminal too and is exactly the signal the filter exists to stop burying: it may
  still hold a workspace lease, and the only way out of it is a person deciding.
  IDLE stays as well, although it reads as residue — it is a live session, and it
  is the conversation the next `pied plan` continues rather than replaces, so
  hiding it makes "am I carrying on or starting over" unanswerable from the
  default view. `--json` is filtered too, since a script stripping discarded
  agents by hand was the complaint; the shape is unchanged and `hiddenAgents` is
  additive.
- **The browser keeps the last `MAX_LINES` of conversation and says how many it
  dropped.** A bound put in before it is needed rather than after a measured
  slowdown: 650 lines of *conversation* — where this repository's log stood after
  a fortnight — render fine, and an event log only ever grows, so the number that
  does not is the one worth choosing deliberately. The count and `pied events` are
  printed rather than the beginning being quietly cut, because a feed that
  silently starts in the middle looks like one that was always that short.
- **The web palette is six accents with one meaning each, and the horizon is a
  status indicator.** aqua is the machine working, palm is it ended well, amber is
  your turn, coral is it went wrong, haze is background fact, cream is speech —
  and nothing borrows another's. `--rose` is the seventh and is never applied to
  anything: it exists so the sky has a band between the amber and the deep blue,
  which is what stops a gradient from reading as a fade. The horizon under the
  header turns from sea to sunset when anything is waiting on a person, which is
  the one question the page exists to answer; the count is in the header as text
  as well, because a line of colour cannot be the only place it lives.
- **The browser is the terminal, in the browser. The palette is the only thing
  that is not.** One monospace grid, the author column at the terminal's own
  `AUTHOR_WIDTH` (`14ch`, so the two line up at the same place), rules drawn in
  `─`, `STATE_LOOK`'s glyphs, buttons that are words in brackets which invert on
  hover the way a terminal selection does, key hints along the bottom, and
  overlays that replace the screen rather than floating over a dimmed one. No
  cards, no corner radii, no shadows. Someone who knows `pied tui` already knows
  the page, and the two can be checked against each other by looking.
  Two earlier attempts got this backwards and are worth not repeating: a dark navy
  page with accent colours (a 2020s dark theme wearing the palette), and then a
  sunset filling the background behind web cards (the same page, better lit).
  City pop is in the colour and nowhere else — the rules carry an evening-sky
  gradient through `background-clip: text` on the `─` glyphs themselves, and the
  background holds only a trace of sunset at the bottom edge, because a console
  is very nearly one flat colour.
- **`STATE_LOOK` is in `@pied/shared`.** The browser used to draw a coloured dot
  where the terminal drew a glyph, so one state had two appearances that could not
  be checked against each other — and a dot cannot say which of `?` and `!` it is
  standing in for. `StateTone` is the semantic category each surface maps to its
  own colour; it is deliberately a different type from a feed entry's `Tone`,
  which answers a different question about a different thing.
- **The feed renders `**bold**` and `` `code` `` and nothing else.** Models answer
  in markdown, so leaving it raw put `**like this**` in the middle of a sentence
  somebody was reading. A parser is a dependency and a sanitising problem for two
  syntaxes; the regex handles the two that turn up, and because it emits no links,
  images or HTML there is nothing to inject through.
- **An approval hands the tool back its original input.** `updatedInput` is what
  the tool runs with, not a patch over what it asked for — approving with `{}`
  runs `Bash` with no command. `provider-claude/src/permissions.ts` is a separate
  tested function for exactly this reason.
- **`workspace.setup` runs a command instead of linking dependencies in.** A
  shared `node_modules` would let one agent's `npm install` break another
  agent's build mid-run, with nothing in the log to attribute it to. Slower and
  isolated beats faster and silently entangled.
- **`workspace.setup` has no default.** Guessing either burns minutes per
  dispatch or does nothing useful; `doctor` detects the gap from a lockfile and
  warns, which is the same detect-don't-guess rule as `automatable: false`.
- **A missing secret is a doctor check with no `fix`, and there is no command that
  would be one.** `SecretStore.get` reads `process.env` and nothing else, so
  `pied config set` has no path for a secret — a check that printed
  `secrets.SLACK_BOT_TOKEN` handed out `unknown setting`. Nor is there a portable
  line to print instead: `set NAME=v` is cmd's, git-bash reads it as positional
  parameters, PowerShell will not parse the `<`, and the same shape already cost
  this repository a corrupted `info/exclude` (`appendLineCommand`). So the detail
  carries the whole answer, including the part no shell fixes: the value is read
  from the environment of the *process running Pied*, and a process already up
  keeps the environment it started with.
- **`plugins.git.worktreeRoot` cannot be changed while an agent holds a
  workspace.** `acquire` looks for a worktree where the *current* root would put
  one, so a moved root sends a held task down the fresh branch, where
  `worktree add -B` fails: that branch is already checked out at the old path.
  The work is still on disk, so `vcs-git`'s `probe()` reports it as a warning
  naming the old root rather than letting the next dispatch discover it.
- **The detected VCS provider is probed by `doctor`, not just named.** Its
  `probe()` used to be dead code — the VCS reached `runDoctor` as an id string
  rather than a provider, so `vcs.git.remote`, `vcs.p4.poolRoot` and the rest
  were written, documented as rolled in, and never run. Only the *detected* one
  is probed: on a git machine, probing Perforce would report `p4` as missing
  when nothing here needs it.

## Writing a plugin

**Read `packages/plugins/README.md` first** — it has the full contracts, a
worked example of each kind, and the mistakes that cost the most time. The
summary below is orientation only.

Three kinds, one manifest, one loader. Bundled plugins under
`packages/plugins/*` use the identical contract, so read one as the reference.

```jsonc
// pied.plugin.json
{
  "id": "my-provider",          // ^[a-z0-9][a-z0-9-]*$
  "kind": "provider",           // provider | vcs | extension
  "apiVersion": 1,
  "displayName": "My Provider",
  "entry": "./dist/index.js",
  "secrets": ["MY_API_KEY"]     // NAMES only, never values
}
```

```ts
import { defineProvider } from '@pied/plugin-api';
export default defineProvider({
  createAdapter(host) { /* host = { logger, config, secrets, paths } */ },
});
```

Extension contribution points: `registerMcpServer`, `registerOrchestratorTool`,
`registerDoctorCheck`, `onAgentStateChange`, `onPublished`, and
`requestUserApproval`. Anything irreversible and outward-facing must go through
the last one — see `ext-gitlab` for the shape.

**Nothing routes to a contributed tool.** The orchestrator sees its `name`,
`description`, and `inputSchema` and decides on its own, so the description is
the routing logic: say *when* to reach for the tool, not only what it does. Only
the orchestrator receives them — workers stay on code and their workspace.

Rules:

- Import from `@pied/plugin-api` and nothing else in this repo. That boundary is
  why core refactors don't break third-party plugins.
- `probe()` must not throw. Report problems as `DoctorCheck` issues — they are
  rolled into `pied doctor` verbatim.
- Emit `{kind:'session', providerSessionId}` **as early as possible**. Without it
  a daemon restart cannot re-attach and the agent is orphaned.
- Set `capabilities.guard` to what you measured, not what you expect. `sandbox`
  means you verified the sandbox blocks *network egress* — `git push` is a
  network action, so a filesystem-only sandbox is `none`.
- Emit `{kind:'guardDenied'}` when you refuse a publish verb. Seeing the denial
  in the log is how a user confirms the gate works.
- Search order is bundled → `PIED_HOME/plugins` → `<project>/.pied/plugins`, and
  later wins by id. That is the supported way to replace a bundled plugin.

## Command reference

```
./pied plan "<request>"                orchestrator splits it into a plan you approve
./pied approve-plan <planId>           approve the plan and dispatch its agents
./pied reject-plan <planId> ["why"]    dismiss a proposal
./pied doctor [--json]                 diagnose; works with no daemon running
./pied schema config|events|protocol|plugin|task
./pied install [--dir D]               put `pied` on PATH, pointing at this checkout
./pied uninstall [--dir D]             take it off again
./pied plugin list [--json]
./pied project list [--json]           every project this machine knows, and its port
./pied project forget [dir]            drop one; its event log stays where it is
./pied daemon [--port N]               foreground; other commands auto-start it
./pied stop [--force]                  stop the daemon; the next command starts one
./pied mcp                             MCP server on stdio (for AI clients)
./pied tui                             the dashboard in this terminal
./pied open                            browser
./pied status [--all] [--json]
./pied events [--since N] [--agent ID] [--json]
./pied attach [--since N]              stream (runs until killed)
./pied dispatch --task "..." [--title T] [--provider P] [--model M] [--validate CMD]
./pied propose --file plan.json        hand-written multi-task plan
./pied answer <agentId> <requestId> "<text>"
./pied allow|deny <agentId> <requestId>
./pied diff <agentId> [file]
./pied approve <agentId>               approves the publish
./pied rebase <agentId>                sync onto the base branch and re-run the check
./pied confirm|reject <approvalId>     decides an extension's outbound action
./pied park <agentId>                   stop it, keep the workspace, resume later
./pied resume <agentId>                 pick a parked agent back up
./pied discard <agentId>
```

Exit codes: `0` ok, `1` error, `2` usage, `3` doctor found failures.
stdout carries payloads, stderr carries logs — `pied x --json | jq` is safe.

## The orchestrator

It is not a separate mechanism — it is an ordinary agent session with three
differences, which is why it needed no new UI and no provider-specific tool API:

- **No workspace.** It runs in the real checkout, because planning against a
  worktree would mean reading a copy of the project instead of the project.
- **Read-only guard** (`GuardPolicy.readOnly`). Since there is no isolation to
  fall back on, the mutating tools are refused by name — there is no `Bash`
  invocation clever enough to get around `Bash` not being available.
- **A way to hand a plan back**, which is one of two things depending on the
  provider. See below.

It proposes and stops. `plan.approve` is what creates agents, and MCP cannot
call it — an external AI can suggest five agents but not start them.

`parsePlan` throws on a malformed plan instead of skipping the bad task. Telling
the user five agents are coming when four are is worse than failing.

**One conversation per project, not one session per sentence.** Every
`plan.request` used to open its own orchestrator, so the thing could not be
corrected — only re-asked, with more words, by something that had never heard
the first attempt; and a second message sent while the first was still being
answered produced two sessions racing to propose two plans about one request.
`requestPlan` now routes into the live session, `IDLE` is where it waits between
turns, and `fresh: true` is how a person starts over. Nothing about the gate
changed: it still only proposes.

**A message that arrives mid-turn waits for the turn to end.** The provider
would take it now — that is what `capabilities.steer` means — but a sentence
dropped into the middle of a turn is not what a person typing is doing; they are
saying the next thing. It is durable while it waits (`agent.messageQueued` →
`agent.messageDelivered`) because an in-memory queue loses exactly the sentence
somebody was waiting on, and it is visible while it waits because a message that
will not be read for two minutes otherwise looks like one that was ignored.

**Two routes to a plan, chosen by capability and never by provider id.** A
provider with `customTools && steer` gets `propose_plan` as a tool
(`orchestrator/plan-tool.ts`) and turns that may end in prose. Anything else
keeps the original `outputSchema` route (`capabilities.structuredOutput`), which
is one-shot and unchanged — `codex` is that shape, and dropping the schema route
would have taken the orchestrator away from it entirely. The split exists
because an output schema makes *every* turn a plan: asked "what does this
package do", a schema-bound orchestrator has no legal answer, so it invents work
or fails to match and dies. A malformed plan is refused identically on both
routes; only the consequence differs, because on the tool route there is still a
session that can be told.

## What is left

`ROADMAP.md` orders the remaining work and says which parts Pied can run
itself. The plans under `plans/` are `pied propose --file` inputs — proposing
one and approving it dispatches the agents that do the work.

## Current scope

Phase 3 is done: the MCP surface and `provider-codex` are both in. Four
surfaces: web, CLI, TUI (which spans projects), and MCP (stdio, for AI clients
like Claude Desktop). Two providers (`claude`, `codex`), two VCS plugins
(`git`, `p4`), one extension (`ext-gitlab`).

`codex` is usable and weaker, and the difference matters before you dispatch to
it: `codex exec` has no pre-execution approval hook, so it carries
`guard: 'none'` and nothing stops a worker on it from running `git push`
itself. `probe()` says so as a warning. Prefer `claude` for work you have not
read.

The MCP surface (`packages/mcp`, launched by `pied mcp`) exposes Pied over the
Model Context Protocol on stdio. It marshals Commands and calls CommandBus.execute
with origin 'mcp' — no behaviour lives in the surface itself, exactly like the CLI.
The hard invariants:

- No tool exists for `plan.approve`, `publish.approve`, `approval.resolve`, or
  any permission decision. `COMMAND_POLICY` refuses them, but the point is the
  tool is not even registered — an external AI never sees an approval affordance.
- The MCP tool set is a strict subset of what the CLI can do.
- `agent.dispatch` from MCP is gated by config `mcp.allowDirectDispatch` (default
  off). MCP proposes plans; humans approve them.

Verified by execution, not just compilation:

- `engine.integration.test.ts` and `orchestrator.test.ts` cover the engine,
  the orchestrator, and the rebase path with a scripted fake provider.
- `mcp-surface.test.ts` asserts both invariants: no approval-shaped tool is
  registered, and no agent can reach PROVISIONING through MCP without a
  `plan.approve` event from web or cli in the log.
- The `claude` adapter has been run against real Claude Code sessions: a
  question round trip, a blocked `git push`, an approved publish that reached
  the remote, and a real orchestrator run that read the project, split two bugs
  by file, and fanned out to two agents that both landed.

`provider-claude` sets `permissionMode: 'acceptEdits'` on purpose, and the
reason is narrower than it looks. **Edit and Write are confined to the workspace
by the SDK; Bash is not.** A dogfood run proved it — an agent asked to measure
whether `codex sandbox` blocks network egress built its scratch repository in
`/tmp`, outside its worktree, and the guard let it, because the guard matches
publish verbs and cannot parse every path an arbitrary shell command will touch.

So the two halves are deliberate and not symmetrical:

- Edits do not prompt. They cannot leave the worktree, and a one-file task
  needed four approvals before this changed — which trains the user to click
  through, and a user who clicks through is not a gate.
- Bash reaches `canUseTool` every time unless a rule the operator wrote says
  otherwise. It is the one tool that can leave the worktree, and there is no
  filesystem confinement behind it, so whoever answers that prompt **is** the
  boundary.

This used to read "do not optimise this by auto-allowing Bash the guard did not
deny", and `agent.autoAllow` is that optimisation, so the rule has to say what
actually holds now. What changed is *who* decides, not *how much* is eligible:

- The operator may pre-commit their own decisions, in a list they can read back
  (`autoAllow`), narrowed by one nothing may override (`alwaysAsk`).
- A model may answer what those rules leave `undecided`, opt-in and off by
  default.
- The eligible set itself is unchanged and is not negotiable. A chained,
  quoted, substituted or redirected command, anything the layer-2 guard denies,
  and anything in `alwaysAsk` all reach a person — screener or no screener.
  Widening *that* is the thing this paragraph still forbids, because it is what
  makes the rules checkable by reading a regex instead of trusting a judgement.

The failure it was written against has not gone anywhere: the same dogfood run
had an operator batch-approving prompts without reading them. A list written
once and reviewed is the opposite of that; a loop that clicks yes is not.

The PreToolUse guard runs under every permission mode regardless.

Not built yet: both `provider-ollama` variants, the Sentry/URL-fetch/Slack
extensions, and `plugin scaffold`/`validate`. The contracts they need already
exist in `plugin-api` and `COMMAND_POLICY`; do not invent parallel ones.
`plans/` holds them as `pied propose --file` inputs.
