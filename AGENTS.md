# Pied — notes for agents working on this repo

Pied is an orchestrator: it dispatches coding agents into isolated workspaces and
gates anything that leaves the machine behind a human approval. If you are an AI
working *on* Pied, read this first — several things here look like they could be
simplified and cannot be.

## Setup, unattended

```sh
npm install
npm run build            # tsc --build across the workspace
npm run build -w @pied/web
node packages/cli/dist/bin.js doctor --json
```

`doctor` is the entry point for setting this up without a human. It returns a
`fix.command` for every problem, so the loop is: run it, apply the fixes it
lists, run it again, until `ok: true`.

**Stop at `automatable: false`.** Those fixes need a browser login, a credential,
or a decision that changes the project layout. Print the command for the user and
wait; do not run it on their behalf. That flag is the boundary of unattended
setup.

```sh
npm test                 # 68 tests, no network, no real model calls
```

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
  cli/          pied ... — every command non-interactive, every command --json
  web/          React SPA served by the daemon; an observer that can come and go
  plugins/      bundled plugins, loaded by the same loader as user plugins
```

## Things that look wrong and are not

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
- **`Engine.requestUserApproval` returns false.** There is no generic approval UI
  yet. An unimplemented approval path must not become an implicit "yes" for
  something that leaves the machine.
- **The CLI sets `process.exitCode` instead of calling `process.exit()`.**
  Exiting mid-close trips a libuv assertion on Windows.
- **The daemon reports `projectDir` on `/health` and the client checks it.** One
  daemon serves one project but the port is global.

## Writing a plugin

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
pied doctor [--json]                 diagnose; works with no daemon running
pied schema config|events|protocol|plugin
pied plugin list [--json]
pied daemon [--port N]               foreground; other commands auto-start it
pied open                            browser
pied status [--json]
pied events [--since N] [--json]     one-shot dump
pied attach [--since N]              stream (runs until killed)
pied dispatch --task "..." [--title T] [--provider P] [--model M] [--validate CMD]
pied propose --file plan.json        multi-task plan, needs approval
pied approve-plan <planId>
pied answer <agentId> <requestId> "<text>"
pied allow|deny <agentId> <requestId>
pied diff <agentId> [file]
pied approve <agentId>               approves the publish
pied discard <agentId>
```

Exit codes: `0` ok, `1` error, `2` usage, `3` doctor found failures.
stdout carries payloads, stderr carries logs — `pied x --json | jq` is safe.

## Current scope

Phase 1: one provider (`claude`), one VCS (`git`), one agent at a time, no
orchestrator LLM, no extensions.

Verified by execution: `packages/core/test/engine.integration.test.ts` covers the
engine end to end with a scripted fake provider, and the `claude` adapter has
been run against a real Claude Code session (question round trip, a blocked
`git push`, and an approved publish that reached the remote).

`provider-claude` sets `permissionMode: 'acceptEdits'` on purpose. The worktree
is the isolation boundary and the agent cannot write outside it, so prompting per
edit only trains the user to click through — a one-file task needed four
approvals before this changed. Bash still reaches `canUseTool`, and the
PreToolUse guard runs under every permission mode.

Not built yet: the orchestrator agent, `vcs-p4` and its workspace pool, the MCP
server, `provider-codex`, `provider-ollama`, and the Sentry/URL-fetch/Slack
extensions. The contracts they need already exist in `plugin-api` and
`COMMAND_POLICY`; do not invent parallel ones.
