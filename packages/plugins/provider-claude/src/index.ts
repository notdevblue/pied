import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createSdkMcpServer, query } from '@anthropic-ai/claude-agent-sdk';
import type {
  HookJSONOutput,
  McpServerConfig as SdkMcpServerConfig,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  defineProvider,
  type AgentAdapter,
  type AgentEvent,
  type AgentSession,
  type AgentSpec,
  type DoctorCheck,
  type GuardPolicy,
  type PluginHostApi,
  type ProbeResult,
  type UserResponse,
} from '@pied/plugin-api';
import { decide, type PendingRequest } from './permissions.js';
import { NOT_LOGGED_IN, checkAuth } from './auth.js';
import { ProviderOutput, isUnreadableOutput } from './output.js';
import { AsyncQueue } from './queue.js';
import { spawnClaude, type SpawnFor } from './spawn.js';
import { toSdkTools } from './tools.js';

/**
 * Claude Code provider, built on @anthropic-ai/claude-agent-sdk.
 *
 * Two things make this the richest adapter Pied has:
 *
 *  - `canUseTool` gives a real mid-run question channel. The SDK routes the
 *    AskUserQuestion tool through it, so "agent asks -> tab shows it -> user
 *    answers -> agent continues" is one callback rather than screen-scraping.
 *  - Streaming input mode keeps the session open, which is what `send`,
 *    `interrupt`, and post-rebase re-validation need.
 *
 * The publish guard is installed as a PreToolUse hook rather than only as a
 * `disallowedTools` entry. A deny list matches tool names, so it cannot see
 * `cd sub && git push`, and `canUseTool` is skipped entirely for tools that
 * project settings have already allowed. The hook runs either way.
 */

const KNOWN_MODELS = ['fable', 'opus', 'sonnet', 'haiku'];

/** How much of each stderr chunk is worth a debug line while things are going well. */
const STDERR_LOG_CHARS = 500;

/**
 * How many times a *starting* session may be reopened after the CLI writes
 * something the stream-json parser cannot read.
 *
 * Two, mirroring the core's `MAX_VALIDATION_RETRIES`, so three attempts in all.
 * The budget exists because this failure has been observed as a race and not as
 * a fault: five agents dispatched at once, one died on the first line of stdout,
 * and re-dispatching the identical task straight afterwards worked. A transient
 * contaminant on a stream that is only ever read once cost a whole agent, and a
 * bounded reopen is the cheapest honest answer — the alternative of retrying
 * forever would hide a CLI that is genuinely broken, which is why the budget is
 * small and running out still ends in FAILED.
 *
 * Deliberately narrow in two directions:
 *
 *  - **Only before the session id is known.** Emitting `session` is what makes
 *    the provider's session id durable and re-attachable; reopening after that
 *    would leave the log naming a session that no longer exists, and a restart
 *    would re-attach to the wrong one. Before it, nothing has been claimed and
 *    nothing has been shown to anyone, so the task can simply be asked again.
 *  - **Only for unreadable output.** A refused spawn, a missing executable or a
 *    signed-out CLI fail the same way every time; retrying those spends the
 *    user's minutes to reprint an answer they already had.
 *
 * The diagnostic is written on *every* parse failure, retried or not — the
 * question "what did it actually print" has to be answerable whether or not a
 * reopen was allowed.
 */
const MAX_START_RETRIES = 2;

/**
 * Everything that can change something, refused by name.
 *
 * A read-only session (the orchestrator) runs in the user's actual checkout
 * rather than a worktree, so there is no isolation to fall back on. Denying the
 * mutating tools outright is enforceable in a way that inspecting their
 * arguments is not — there is no `Bash` invocation clever enough to get around
 * `Bash` not being available.
 */
const MUTATING_TOOLS = [
  'Bash',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'KillShell',
  'BashOutput',
];

function compilePatterns(policy: GuardPolicy): { re: RegExp; source: string }[] {
  const out: { re: RegExp; source: string }[] = [];
  for (const source of policy.deniedCommandPatterns) {
    try {
      out.push({ re: new RegExp(source, 'i'), source });
    } catch {
      // A malformed pattern is skipped rather than disabling the whole guard.
    }
  }
  return out;
}

const HOST_TOOL_SERVER = 'pied';

/**
 * Attach extension-contributed capability to a session.
 *
 * Host tools run in this process through an in-process MCP server; external MCP
 * servers are passed through as configuration. Both end up namespaced by the SDK
 * as `mcp__<server>__<tool>`, and read-only sessions must still be able to call
 * them — so the names are added to `allowedTools` explicitly rather than relying
 * on the deny list not catching them.
 */
function buildToolOptions(
  spec: AgentSpec,
  logger: PluginHostApi['logger'],
): { mcpServers?: Record<string, SdkMcpServerConfig>; allowedTools?: string[] } {
  const servers: Record<string, SdkMcpServerConfig> = {
    ...(spec.mcpServers as Record<string, SdkMcpServerConfig> | undefined),
  };
  const allowed: string[] = [];

  const hostTools = spec.tools ?? [];
  if (hostTools.length > 0) {
    const sdkTools = toSdkTools(hostTools, logger);
    if (sdkTools.length > 0) {
      servers[HOST_TOOL_SERVER] = createSdkMcpServer({ name: HOST_TOOL_SERVER, tools: sdkTools });
      for (const t of hostTools) allowed.push(`mcp__${HOST_TOOL_SERVER}__${t.definition.name}`);
    }
  }
  for (const name of Object.keys(spec.mcpServers ?? {})) allowed.push(`mcp__${name}`);

  if (Object.keys(servers).length === 0) return {};
  return { mcpServers: servers, allowedTools: allowed };
}

/**
 * Flatten a tool_result payload to text.
 *
 * Truncated from the end: a build failure puts the error last and the banner
 * first, so keeping the head would keep the useless half.
 */
const MAX_RESULT_CHARS = 4000;

function resultText(content: unknown): string {
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((b) =>
              typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text'
                ? String((b as { text?: unknown }).text ?? '')
                : '',
            )
            .join('')
        : '';
  const trimmed = raw.trim();
  return trimmed.length <= MAX_RESULT_CHARS
    ? trimmed
    : `...${trimmed.slice(-MAX_RESULT_CHARS)}`;
}

function commandOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const cmd = (input as { command?: unknown }).command;
  return typeof cmd === 'string' ? cmd : undefined;
}

interface ParsedQuestion {
  readonly question: string;
  readonly options: string[];
}

/**
 * Pull the human-readable question out of an AskUserQuestion input.
 *
 * The tool's real shape is `{questions:[{question, header, options:[{label,
 * description}]}]}` — nested, and with options as objects rather than strings.
 * Rendering the raw input would put a wall of JSON in front of the user, so this
 * flattens it, and falls back to the serialized input only if the shape ever
 * changes underneath us.
 */
function parseAskInput(input: Record<string, unknown>): ParsedQuestion {
  const list = input['questions'];
  const first = Array.isArray(list) ? (list[0] as Record<string, unknown> | undefined) : undefined;

  const question =
    typeof first?.['question'] === 'string'
      ? (first['question'] as string)
      : typeof input['question'] === 'string'
        ? (input['question'] as string)
        : JSON.stringify(input);

  const rawOptions = first?.['options'] ?? input['options'];
  const options = Array.isArray(rawOptions)
    ? rawOptions.map((o) => {
        if (typeof o === 'string') return o;
        const label = (o as Record<string, unknown>)?.['label'];
        return typeof label === 'string' ? label : String(o);
      })
    : [];

  return { question, options };
}

export class ClaudeSession implements AgentSession {
  readonly id: string;
  readonly events = new AsyncQueue<AgentEvent>();

  #input = new AsyncQueue<SDKUserMessage>();
  readonly #pending = new Map<string, (r: PermissionResult) => void>();
  /**
   * What each parked request originally asked for.
   *
   * Kept for *every* request, not only AskUserQuestion: an approval has to hand
   * the tool back the input it approved, or the tool runs with none.
   */
  readonly #asks = new Map<string, PendingRequest>();
  readonly #guard: { re: RegExp; source: string }[];
  /** tool_use id -> name, so a result can be labelled with the tool that ran. */
  readonly #toolNames = new Map<string, string>();
  readonly #spec: AgentSpec;
  readonly #logger: PluginHostApi['logger'];
  readonly #spawnFor: SpawnFor;
  /**
   * Every text asked for but not yet witnessed by a live session.
   *
   * A reopened attempt is a brand new CLI process with no memory, so the task —
   * and anything sent before the session id arrived — has to be asked again.
   * Cleared on `init`, which is also the last moment a reopen is allowed, so it
   * never grows past the start of a session.
   */
  #outbox: string[];
  #output = new ProviderOutput();
  #query: Query;
  #sessionId = '';
  #closed = false;

  constructor(spec: AgentSpec, host: PluginHostApi, spawnFor?: SpawnFor) {
    this.id = spec.agentId;
    this.#spec = spec;
    this.#logger = host.logger;
    this.#guard = compilePatterns(spec.guard);
    this.#outbox = [spec.task];
    this.#spawnFor =
      spawnFor ??
      ((out) =>
        spawnClaude(out, (data) =>
          host.logger.debug('claude stderr', { data: data.slice(0, STDERR_LOG_CHARS) }),
        ));

    this.#loadInput();
    // The first query is opened here rather than inside `#run`, so a provider
    // that cannot be spawned at all still rejects `start()`. The core fails the
    // agent either way, but only one of the two routes avoids claiming the agent
    // reached RUNNING before it did.
    this.#query = this.#openQuery();

    void this.#run();
  }

  /** A fresh input stream carrying everything the next process still has to hear. */
  #loadInput(): void {
    this.#input.close();
    this.#input = new AsyncQueue<SDKUserMessage>();
    for (const text of this.#outbox) this.#input.push(this.#userMessage(text));
  }

  #openQuery(): Query {
    const spec = this.#spec;
    return query({
      prompt: this.#input,
      options: {
        cwd: spec.cwd,
        ...(spec.model === undefined ? {} : { model: spec.model }),
        // The SDK has no first-class effort option; it forwards extraArgs to the
        // CLI, which takes `--effort low|medium|high|xhigh|max`.
        ...(spec.effort === undefined ? {} : { extraArgs: { effort: spec.effort } }),
        ...(spec.resume === undefined ? {} : { resume: spec.resume.providerSessionId }),
        // Project settings may add CLAUDE.md and allow-rules, which is useful.
        // They cannot weaken the guard: the PreToolUse hook below runs even for
        // a tool the settings pre-approved.
        settingSources: ['project'],
        // The workspace *is* the isolation: the agent has its own worktree and
        // cannot write outside it, so prompting on every file edit only trains
        // the user to click through. Observed on a real run — a one-file task
        // needed four approvals before this was changed. Bash and other tools
        // still reach canUseTool, and the PreToolUse guard runs regardless of
        // permission mode, so publish stays blocked.
        permissionMode: spec.guard.readOnly ? 'default' : 'acceptEdits',
        disallowedTools: spec.guard.readOnly
          ? MUTATING_TOOLS
          : ['Bash(git push:*)', 'Bash(p4 submit:*)', 'Bash(p4 shelve:*)', 'Bash(gh pr create:*)'],
        ...(spec.outputSchema === undefined
          ? {}
          : { outputFormat: { type: 'json_schema', schema: spec.outputSchema } }),
        ...buildToolOptions(spec, this.#logger),
        hooks: {
          PreToolUse: [{ hooks: [async (input) => this.#preToolUse(input)] }],
        },
        canUseTool: async (toolName, input) => this.#canUseTool(toolName, input),
        // No `stderr` here: it is read only inside the SDK's own spawn, which
        // `spawnClaudeCodeProcess` replaces. stderr is wired in `spawnClaude`.
        spawnClaudeCodeProcess: this.#spawnFor(this.#output),
      },
    });
  }

  #userMessage(text: string): SDKUserMessage {
    return {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: this.#sessionId,
    } as SDKUserMessage;
  }

  /**
   * Layer 2 of the publish gate, inside the worker's own session.
   *
   * Returning a `deny` decision here also tells the model *why*, so it stops
   * retrying variations and reports back instead.
   */
  async #preToolUse(input: unknown): Promise<HookJSONOutput> {
    const hook = input as { tool_name?: string; tool_input?: unknown };
    const command = commandOf(hook.tool_input);
    if (!command) return { continue: true };

    for (const { re, source } of this.#guard) {
      if (re.test(command)) {
        this.events.push({ kind: 'guardDenied', command, pattern: source });
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason:
              'Publishing is gated on explicit user approval in Pied. Do not attempt to push, ' +
              'submit, or open a PR. Finish the change, then report — the user approves the publish.',
          },
        };
      }
    }
    return { continue: true };
  }

  /**
   * Interactive permission and question channel.
   *
   * AskUserQuestion is surfaced as an `ask` (the tab renders a question with
   * options); anything else is an `approve` (the tab renders a permission
   * prompt). Both park here until the core calls `respond`.
   */
  async #canUseTool(toolName: string, input: Record<string, unknown>): Promise<PermissionResult> {
    const command = commandOf(input);
    if (command) {
      for (const { re, source } of this.#guard) {
        if (re.test(command)) {
          this.events.push({ kind: 'guardDenied', command, pattern: source });
          return {
            behavior: 'deny',
            message:
              'Publishing is gated on explicit user approval in Pied. Finish the change and report.',
          };
        }
      }
    }

    const requestId = randomUUID();
    const decision = new Promise<PermissionResult>((resolve) => {
      this.#pending.set(requestId, resolve);
    });

    if (toolName === 'AskUserQuestion') {
      const parsed = parseAskInput(input);
      this.#asks.set(requestId, { input, question: parsed.question });
      this.events.push({
        kind: 'ask',
        requestId,
        question: parsed.question,
        ...(parsed.options.length === 0 ? {} : { options: parsed.options }),
      });
    } else {
      this.#asks.set(requestId, { input });
      this.events.push({ kind: 'approve', requestId, tool: toolName, input });
    }

    return decision;
  }

  /**
   * One session, across as many CLI processes as it takes to get started.
   *
   * The loop body is a whole session; everything after the first pass exists
   * because starting one is the point where the provider can fail on nothing at
   * all. The events queue outlives an attempt on purpose — a reopen the core can
   * see is a reopen the core has to have a state for, and there is none.
   */
  async #run(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const output = this.#output;
      const query = this.#query;
      try {
        for await (const msg of query as AsyncIterable<SDKMessage>) {
          this.#onMessage(msg);
        }
        // No `done` here. Every turn already emits one from its `result` message,
        // and in streaming input mode this loop only ends when the session does —
        // so a `done` here would either be a duplicate the core counts as a second
        // completed turn, or a claim that a turn finished when the SDK actually
        // went away mid-turn. Ending the stream is the honest report; the core
        // reads that as the session dying and says so.
        break;
      } catch (err) {
        const retrying = this.#canReopen(err, output, attempt);
        if (isUnreadableOutput(err, output.sawPlainStdout)) {
          this.#reportUnreadable(err, output, attempt, retrying);
        }
        if (retrying && this.#reopen()) continue;
        this.events.push({ kind: 'error', message: this.#describe(err, output, attempt) });
        break;
      }
    }
    this.events.close();
  }

  #canReopen(err: unknown, output: ProviderOutput, attempt: number): boolean {
    return (
      attempt <= MAX_START_RETRIES &&
      !this.#closed &&
      // The session id is what the core made durable, so it is also the line
      // past which a different CLI process would make the log wrong.
      this.#sessionId === '' &&
      // A permission promise belongs to the session that returned it; nobody
      // could answer one held by a process that is already gone.
      this.#pending.size === 0 &&
      isUnreadableOutput(err, output.sawPlainStdout)
    );
  }

  /**
   * Start over against a new CLI process. False when even that failed, which is
   * the point at which the original failure is the one worth reporting.
   */
  #reopen(): boolean {
    this.#output = new ProviderOutput();
    this.#loadInput();
    try {
      this.#query = this.#openQuery();
      return true;
    } catch (err) {
      this.#logger.error('could not reopen the claude session', {
        agentId: this.id,
        reason: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * The raw output goes to the daemon log rather than the event log.
   *
   * `pied logs` is a person asking why one agent died; the event log is replayed
   * forever, dumped by `pied events` and served to the browser. Provider stdout
   * has no business in the second one at that length — and the `AgentEvent` union
   * in `@pied/plugin-api` has nowhere to put it anyway: `error` carries a
   * `message` and nothing else, and widening it there is a breaking change to the
   * one package every third-party plugin compiles against.
   */
  #reportUnreadable(
    err: unknown,
    output: ProviderOutput,
    attempt: number,
    retrying: boolean,
  ): void {
    this.#logger.error('claude wrote stdout the stream-json parser could not read', {
      agentId: this.id,
      attempt,
      retrying,
      reason: err instanceof Error ? err.message : String(err),
      ...(this.#sessionId === '' ? {} : { providerSessionId: this.#sessionId }),
      ...output.diagnostic(),
    });
  }

  #describe(err: unknown, output: ProviderOutput, attempt: number): string {
    const reason = err instanceof Error ? err.message : String(err);
    if (!isUnreadableOutput(err, output.sawPlainStdout)) return reason;

    const headline = output.headline;
    return (
      `the claude CLI wrote something on stdout that is not stream-json, so the session could ` +
      `not be read (${reason})` +
      (headline === '' ? '' : `. It said: ${headline}`) +
      // Only said when a reopen was actually spent. A failure past the session id
      // gets one attempt by design, and "gave up after 1 attempt" would read as a
      // budget running out rather than as a rule.
      (attempt === 1 ? '' : `. Gave up after ${attempt} attempts`) +
      '. The full output is in `pied logs`.'
    );
  }

  #onMessage(msg: SDKMessage): void {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init' && msg.session_id && msg.session_id !== this.#sessionId) {
          this.#sessionId = msg.session_id;
          // Emitted early and on purpose: without it a daemon restart cannot
          // re-attach and the agent is orphaned. `init.model` rides along because
          // it is the only place the model that actually ran is stated.
          const model = (msg as { model?: unknown }).model;
          this.events.push({
            kind: 'session',
            providerSessionId: msg.session_id,
            ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
          });
          // This session id is now the durable one, so no later attempt may
          // replace it — and nothing needs replaying into an attempt that can no
          // longer happen.
          this.#outbox = [];
        }
        break;

      case 'assistant': {
        for (const block of msg.message.content) {
          if (typeof block === 'string') {
            this.events.push({ kind: 'text', text: block });
          } else if (block.type === 'text') {
            this.events.push({ kind: 'text', text: block.text });
          } else if (block.type === 'thinking') {
            this.events.push({ kind: 'thinking', text: block.thinking });
          } else if (block.type === 'tool_use') {
            this.#toolNames.set(block.id, block.name);
            this.events.push({
              kind: 'tool',
              name: block.name,
              input: block.input,
              status: 'start',
            });
          }
        }
        break;
      }

      // Tool results come back as a synthetic user turn. Dropping it left the
      // log showing what an agent tried and never what happened, so a command
      // that failed four different ways looked like four unexplained attempts.
      case 'user': {
        const content = msg.message.content;
        if (typeof content === 'string') break;
        for (const block of content) {
          if (typeof block === 'string' || block.type !== 'tool_result') continue;
          const name = this.#toolNames.get(block.tool_use_id) ?? 'tool';
          this.#toolNames.delete(block.tool_use_id);
          this.events.push({
            kind: 'tool',
            name,
            input: {},
            status: block.is_error ? 'error' : 'ok',
            result: resultText(block.content),
          });
        }
        break;
      }

      case 'result': {
        const usage =
          msg.subtype === 'success'
            ? {
                inputTokens: msg.usage?.input_tokens,
                outputTokens: msg.usage?.output_tokens,
                costUsd: msg.total_cost_usd,
              }
            : undefined;
        const structured =
          msg.subtype === 'success' ? (msg as { structured_output?: unknown }).structured_output : undefined;
        this.events.push({
          kind: 'done',
          ...(usage === undefined ? {} : { usage }),
          ...(structured === undefined ? {} : { structuredOutput: structured }),
        });
        break;
      }

      default:
        // stream_event / status / hook_response and friends carry no state Pied
        // needs; the assistant and result messages are the authoritative record.
        break;
    }
  }

  async send(text: string): Promise<void> {
    if (this.#closed) throw new Error('session is closed');
    // Recorded until the session id arrives, because until then the process this
    // was written to may still be replaced by one that never heard it.
    if (this.#sessionId === '') this.#outbox.push(text);
    this.#input.push(this.#userMessage(text));
  }

  async respond(requestId: string, response: UserResponse): Promise<void> {
    const resolve = this.#pending.get(requestId);
    if (!resolve) throw new Error(`no pending request ${requestId}`);
    this.#pending.delete(requestId);

    const pending = this.#asks.get(requestId) ?? { input: {} };
    this.#asks.delete(requestId);
    resolve(decide(pending, response) as PermissionResult);
  }

  async interrupt(): Promise<void> {
    await this.#query.interrupt();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    // Unblock anything still waiting on a decision, or the SDK never returns.
    for (const [, resolve] of this.#pending) {
      resolve({ behavior: 'deny', message: 'Pied closed this session.' });
    }
    this.#pending.clear();
    this.#asks.clear();
    this.#outbox = [];
    this.#input.close();
    this.events.close();
  }
}

class ClaudeAdapter implements AgentAdapter {
  readonly capabilities = {
    midRunQuestions: true,
    toolApproval: true,
    resume: true,
    interrupt: true,
    steer: true,
    structuredOutput: true,
    customTools: true,
    guard: 'native',
  } as const;

  readonly #host: PluginHostApi;

  constructor(host: PluginHostApi) {
    this.#host = host;
  }

  async probe(): Promise<ProbeResult> {
    const issues: DoctorCheck[] = [];
    const version = await new Promise<string | null>((resolve) => {
      execFile('claude', ['--version'], { windowsHide: true }, (err, stdout) => {
        resolve(err ? null : stdout.trim());
      });
    });

    if (version === null) {
      issues.push({
        id: 'provider.claude.cli',
        status: 'fail',
        detail: 'the `claude` command is not on PATH',
        fix: {
          command: 'npm install -g @anthropic-ai/claude-code',
          automatable: false,
          reason: 'Installing global software is the user’s call.',
        },
      });
      return { available: false, models: KNOWN_MODELS, issues };
    }

    // `claude auth status` answers in JSON without touching the API, so this
    // is a check now rather than the advice it used to be.
    const auth = await checkAuth();
    if (auth.kind === 'out') {
      issues.push({
        id: 'provider.claude.auth',
        status: 'fail',
        detail: 'claude is not signed in, so any agent dispatched to it would stall',
        fix: {
          command: 'claude auth login',
          automatable: false,
          reason: 'It opens a browser and asks for an account.',
        },
      });
      return { available: false, version, models: KNOWN_MODELS, issues };
    }
    issues.push({
      id: 'provider.claude.auth',
      status: auth.kind === 'in' ? 'pass' : 'warn',
      detail:
        auth.kind === 'in' ? `signed in${auth.account ? ` as ${auth.account}` : ''}` : auth.detail,
    });

    return { available: true, version, models: KNOWN_MODELS, issues };
  }

  /**
   * Refuse rather than stall.
   *
   * A session started without credentials does not error — it waits, so the
   * agent sat in RUNNING with no output for as long as anyone was willing to
   * watch it. Throwing puts the reason in the event log and the agent in
   * FAILED, which is a state a person can act on. Only a definite "signed out"
   * refuses: being unable to check is not evidence of a problem.
   */
  async start(spec: AgentSpec): Promise<AgentSession> {
    const auth = await checkAuth();
    if (auth.kind === 'out') throw new Error(NOT_LOGGED_IN);
    return new ClaudeSession(spec, this.#host);
  }
}

export default defineProvider({
  createAdapter(host: PluginHostApi): AgentAdapter {
    return new ClaudeAdapter(host);
  },
});
