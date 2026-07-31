# Writing a Pied plugin

Three kinds, one manifest, one loader. Everything in this directory ships with
Pied and uses the identical contract, so the fastest way to start is to copy the
closest one:

| You want to… | Kind | Copy |
|---|---|---|
| Run a different coding agent | `provider` | `provider-claude/` |
| Support a different version control system | `vcs` | `vcs-git/` |
| Add a capability around the edges | `extension` | `ext-gitlab/` |

Plugins depend on **`@pied/plugin-api` and nothing else in this repo**. That
boundary is the reason core refactors don't break third-party plugins — if you
find yourself importing from `@pied/core`, something is missing from the API and
that is worth raising instead of working around.

---

## 1. Where plugins live

```
<repo>/packages/plugins/*/     bundled with Pied
%APPDATA%\pied\plugins\*/      installed for this user      (PIED_HOME/plugins)
<project>/.pied/plugins/*/     just for this project
```

All three are scanned by the same code, in that order, and **later wins by id**.
Dropping a directory named `claude` into `.pied/plugins/` replaces the bundled
Claude provider for that project — that is the supported way to fork one.

A directory is a plugin if it contains `pied.plugin.json`. Anything else in
those folders is ignored, so a `README` or a `node_modules` sitting alongside is
harmless.

## 2. The manifest

```jsonc
{
  "id": "my-thing",              // ^[a-z0-9][a-z0-9-]*$ — this is the override key
  "kind": "extension",           // provider | vcs | extension
  "apiVersion": 1,               // must match exactly; a mismatch is reported, not skipped
  "displayName": "My Thing",
  "entry": "./dist/index.js",    // relative, never absolute
  "configSchema": { },           // JSON Schema for this plugin's config block
  "secrets": ["MY_API_KEY"]      // NAMES only. Values never go in here.
}
```

Config comes from `pied.config.json`:

```jsonc
{ "plugins": { "my-thing": { "someOption": true } } }
```

and arrives as `host.config`. Secrets arrive through `host.secrets.get(name)`,
and **only names the manifest declared** resolve — a plugin cannot fish for an
unrelated variable.

Run `./pied schema plugin` for the machine-readable version of all of this.

## 3. The three contracts

### Provider — runs a coding agent

```ts
import { defineProvider } from '@pied/plugin-api';

export default defineProvider({
  createAdapter(host) {
    return {
      capabilities: {
        midRunQuestions: true,   // can ask the user something mid-turn
        toolApproval: true,      // exposes a pre-execution approval hook
        resume: true,            // can re-attach by provider session id
        interrupt: true,
        steer: true,             // accepts input while a turn is running
        structuredOutput: true,  // honours AgentSpec.outputSchema
        customTools: true,       // honours AgentSpec.tools / mcpServers
        guard: 'native',         // 'native' | 'sandbox' | 'none' — see below
      },
      async probe() {
        return { available: true, version: '1.0', models: ['fast'], issues: [] };
      },
      async start(spec) {
        return new MySession(spec, host);  // implements AgentSession
      },
    };
  },
});
```

`AgentSession` produces an async stream of `AgentEvent`s and accepts `send`,
`respond`, `interrupt`, `close`. Read `provider-claude/src/index.ts` for a
complete one.

Three rules that are easy to get wrong:

- **Emit `{kind:'session', providerSessionId}` as early as you can.** Without it
  a daemon restart cannot re-attach and the agent is orphaned, with its work
  stranded in a workspace.
- **Set `guard` to what you measured.** `sandbox` means you verified the sandbox
  blocks *network egress* — `git push` is a network action, so a
  filesystem-only sandbox is `none`, not `sandbox`. This value is shown to the
  user; a wrong one is a lie about safety.
- **Emit `{kind:'guardDenied'}` when you refuse a publish verb.** Seeing the
  denial in the event log is how a user confirms the gate works at all.

### VCS — isolates a workspace and publishes

```ts
import { defineVcs } from '@pied/plugin-api';

export default defineVcs({
  async detect(dir) { /* can I manage this directory? */ return false; },
  createProvider(host) {
    return {
      async capacity() { return { available: null, total: null }; }, // null = unbounded
      async acquire(taskId) { /* return an isolated Workspace */ },
      async changedFiles(ws) { return []; },
      async diff(ws, file) { return ''; },
      async syncLatest(ws) { return { conflicts: [] }; },
      async publish(ws) { /* called ONLY by the core, after a human approves */ },
      async release(ws, reason) { /* 'published' | 'discarded' */ },
      async probe() { return { available: true, issues: [] }; },
    };
  },
});
```

**Report `fresh` honestly.** A `Workspace` says whether its root carries build
state from earlier work — did you create this directory, or hand back one that
already existed? A checkout is not a buildable tree: `node_modules`, a venv and
`obj/` are untracked and therefore absent, so the core runs the project's
`workspace.setup` in a fresh root before the agent starts. Say `fresh: true` when
you did not create it and the agent gets an unbuildable tree; say `false` on a
new one and every dispatch pays for setup again.

Which command makes a tree buildable is a property of the *project*, not of your
VCS — do not run `npm install` from a plugin.

**`release(ws, 'published')` must verify that something was actually published**
before it destroys anything. `vcs-git` checks the branch exists on the remote and
throws otherwise. There is deliberately no `crashed` release reason: work that
was neither published nor explicitly discarded keeps its lease so it can be
recovered.

### Extension — optional capability

```ts
import { defineExtension } from '@pied/plugin-api';

export default defineExtension({
  activate(ctx, host) {
    ctx.registerDoctorCheck(async () => [
      { id: 'ext.mine.ready', status: 'pass', detail: 'all good' },
    ]);
  },
});
```

Pied boots and runs its full feature set with **zero extensions loaded** — that
invariant is covered by a test. A throwing `activate`, or a throwing hook, is
isolated and reported; it never takes the daemon down.

## 4. Extension contribution points

| Call | What it does |
|---|---|
| `registerOrchestratorTool(def, run)` | Adds a tool the orchestrator can call while planning |
| `registerMcpServer(name, config, scope)` | Attaches an external MCP server |
| `registerDoctorCheck(run)` | Reports health into `./pied doctor` |
| `onAgentStateChange(fn)` | Observes lifecycle transitions |
| `onPublished(fn)` | Fires after a change reaches the remote |
| `requestUserApproval(req)` | Asks a person before anything leaves the machine |

### How the model decides to call your tool

Nothing in Pied routes to a tool. The orchestrator is a model with your tool's
`name`, `description`, and `inputSchema` in front of it, and it decides. So the
description is not documentation — **it is the routing logic**.

Say *when* to reach for it, not just what it does:

```ts
// The model will rarely call this.
description: 'Reads a ticket.'

// The model calls this when the request mentions a ticket.
description:
  'Read a ticket by id. Use this whenever the request refers to a ticket ' +
  'instead of describing the work, so the plan is based on the ticket text ' +
  'rather than a guess at it.'
```

With the second description, `./pied plan "Do what PIED-7 asks for."` produces a
tool call before the model looks at a single file — it has no other way to learn
what PIED-7 says.

Two constraints worth knowing:

- **Only the orchestrator gets these tools.** Worker agents are deliberately kept
  to code and their workspace.
- **The input schema must be convertible.** Object properties of type `string`,
  `number`, `integer`, `boolean`, string `enum`, `array`, and nested `object` are
  supported. Anything else means the tool is **skipped with an error in the log**
  rather than exposed with unvalidated arguments — check `./pied daemon` output
  if a tool never appears.

### Anything irreversible goes through `requestUserApproval`

Opening a merge request, posting to a channel, filing a ticket — these notify
people and cannot be taken back, so they get the same treatment as a push:

```ts
const ok = await ctx.requestUserApproval({
  title: 'Open a merge request for pied/fix-login?',
  detail: '3 files changed. This notifies anyone watching the project.',
  outboundTo: 'gitlab.example.org',   // shown verbatim, so the user sees where it goes
});
if (!ok) return;
```

It resolves `false` if the user declines *and* if the daemon shuts down while it
is pending — an approval nobody answered is not a yes. `approval.resolve` is
closed to the MCP surface, so an AI driving Pied can never be the one to allow
it.

## 5. Build and load it

Bundled plugins are TypeScript compiled by the root `tsc --build`. A plugin you
drop into `.pied/plugins/` can be a plain `.mjs` file with no build step at all —
see `packages/core/test/fixtures/plugins/provider-fake/index.mjs`.

```sh
./pied plugin list        # loaded, and why anything failed
./pied doctor             # includes every extension's own checks
```

A failure is never silent. A bad manifest, an unimportable entry, or a wrong
apiVersion all show up here with a sentence explaining what to fix.

## 6. Testing

Put tests in `<your-plugin>/test/*.test.ts`; the root vitest config picks them
up. Keep the parsing and decision logic in pure functions so most of it needs no
subprocess — `ext-gitlab/test/shell.test.ts` tests remote-URL parsing and
`glab auth status` output against a real captured sample.

For end-to-end behavior, the fake provider fixture replays a scripted list of
`AgentEvent`s, so the engine can be exercised without spending a model call. It
is loaded through the real loader, so the plugin contract itself stays under
test.

## 7. Mistakes that cost the most time

- **Importing from `@pied/core`.** Only `@pied/plugin-api` is stable.
- **A vague tool description.** The model will not call it; nothing errors.
- **Claiming `guard: 'sandbox'` without checking network egress.** This is a
  safety claim shown to the user.
- **Forgetting `{kind:'session'}`.** Everything works until the daemon restarts,
  then the agent is orphaned.
- **Putting a secret value in `secrets`.** That array is names only.
- **Doing something outward-facing without `requestUserApproval`.** The one rule
  the whole design exists to protect.
