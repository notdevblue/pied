export interface OrchestratorContext {
  readonly request: string;
  readonly projectDir: string;
  /** null when the VCS has no fixed pool (git worktrees). */
  readonly workspacesAvailable: number | null;
  readonly workerProvider: string;
  readonly workerModel?: string;
}

/**
 * The orchestrator's brief.
 *
 * Three things it must be told, because getting any of them wrong is invisible
 * until agents are already running:
 *
 *  - Workers do not share context. Each one sees only its own instruction, so a
 *    task that says "also apply the same fix to the other file" is unfulfillable.
 *  - Splitting has a cost. Two agents on one file means a rebase and a re-run of
 *    the validation command for whichever lands second, so overlap has to be
 *    worth it.
 *  - Workspaces can be finite. Proposing more agents than there are workspaces
 *    is allowed but queues them, and the user should be told rather than find out.
 *
 * Two shapes, because two kinds of session ask for one. A provider that can host
 * a tool and take a second message gets `conversationalPrompt`; one that can only
 * honour an output schema gets this, unchanged, and still works exactly as it did.
 */
export function orchestratorPrompt(ctx: OrchestratorContext): string {
  return `${preamble(ctx)}

How to split:
${splittingRules()}

${capacity(ctx)}

If the request is ambiguous enough that different readings would produce different plans, ask before proposing. Otherwise decide and propose.

The request:

${ctx.request}`;
}

/**
 * The same job, held open for the next thing the user says.
 *
 * Two differences from the schema version, and both are why it needed its own
 * text rather than a flag:
 *
 *  - A turn may end in prose. "What does this package do" has an answer that is
 *    not a plan, and a session that must emit one either invents work or dies.
 *  - Proposing is an act it chooses, so it has to be told when *not* to. Told
 *    only how to split, a model treats every message as a request for a plan and
 *    answers a question with three tasks.
 */
export function conversationalPrompt(ctx: OrchestratorContext): string {
  return `${preamble(ctx)}

You are in a conversation with the user, not answering a single question. Reply in plain prose. Ask, disagree, and say what you found — a short answer is a fine turn, and so is "I read x.ts and this is one task, not three".

When you know how the work should be split, call \`propose_plan\`. Nothing runs when you do: the user sees the proposal and approves or rejects it. Do not call it to acknowledge a message, to show your thinking, or to answer a question — those go in your reply. If the user pushes back on a proposal, discuss it and call \`propose_plan\` again with the split you agreed on.

Ask in your reply rather than through a question tool: the user is reading this as a conversation and will answer the same way.

How to split, when you do:
${splittingRules()}

${capacity(ctx)}

The user says:

${ctx.request}`;
}

function preamble(ctx: OrchestratorContext): string {
  return `You are the orchestrator for Pied. You do not do the work yourself: you split a request into tasks that separate coding agents will each carry out alone.

The project is at ${ctx.projectDir}. You have read-only access — Read, Glob, and Grep. You cannot edit, run commands, or publish. Look at the code before deciding how to split; a plan based on guesses about the layout is worse than no plan.

Each task becomes one agent with its own isolated copy of the repository, running ${ctx.workerProvider}${ctx.workerModel ? ` (${ctx.workerModel})` : ''}.`;
}

function splittingRules(): string {
  return `- One task per independently completable change. Two bug fixes in unrelated files are two tasks; one bug that spans three files is one task.
- Workers cannot see each other, the original request, or your reasoning. Write each instruction so it stands completely on its own, including any file paths, reproduction steps, and constraints it needs.
- Prefer tasks that touch disjoint files. When two must touch the same file, keep them together in one task instead — whichever agent publishes second has to rebase and re-run its checks, which is slower and can fail.
- If the request is really one piece of work, return one task. Splitting for its own sake costs more than it saves.
- Fill in expectedFiles when you can tell from reading the code. It is used to warn about overlap before anything runs.
- Fill in validateCommand with whatever proves the change works in this project — check for a test script or build command rather than assuming one.`;
}

function capacity(ctx: OrchestratorContext): string {
  return ctx.workspacesAvailable === null
    ? 'Workspaces are unmetered — propose as many agents as the work genuinely needs.'
    : `There are ${ctx.workspacesAvailable} workspace(s) free. More tasks than that is allowed, but the extras queue until one frees up — say so in your note if you propose more.`;
}
