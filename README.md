# Pied

An orchestrator for coding agents. It dispatches them into isolated workspaces,
lets you answer their questions from a browser or a terminal, and never lets a
change leave your machine without you approving it.

Requires Node.js 22+ and git.

```sh
npm install && npm run build && npm run build -w @pied/web
./pied doctor            # pied.cmd on PowerShell/cmd
```

## What it does

- **One workspace per agent.** Git worktrees today, a reusable Perforce client
  pool next, both behind the same plugin contract — so two agents editing the
  same file never fight over one checkout.
- **Answer agents where you are.** Dispatch from the CLI, walk away, open the
  browser hours later and see the whole run. The daemon is the source of truth;
  the UI is an observer that can come and go.
- **Publishing is yours.** Agents are blocked from `git push` / `p4 submit` at
  three independent layers. The core performs the push itself, after you click
  approve or run `pied approve <agent>`.
- **Providers and VCSs are plugins.** Claude Code and git ship in the box using
  the same loader and manifest as anything you write. Drop a directory into
  `.pied/plugins/` to add or replace one.
- **Built to be driven by an AI.** Every command is non-interactive and speaks
  `--json`; `pied doctor` hands back the next command to run and marks the ones a
  human has to do themselves.

## Try it

```sh
cd your-git-repo
pied dispatch --task "fix the login redirect" --title "login redirect"
pied status                 # shows any question the agent is waiting on
pied answer <agent> <req> "use the query param"
pied diff <agent>
pied approve <agent>        # the only thing that pushes
pied open                   # or do all of the above in the browser
```

## Status

Phase 1: Claude Code + git, one agent at a time, no orchestrator LLM yet.
See `AGENTS.md` for the architecture, the invariants, and how to write a plugin.
