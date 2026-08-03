import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile, unlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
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
import { checkAuth, NOT_LOGGED_IN } from './auth.js';
import { AsyncQueue } from './queue.js';

/**
 * Codex CLI provider, using `codex exec --json` for JSONL streaming.
 *
 * Key differences from Claude Code:
 *  - No mid-run approval hook — codex exec runs autonomously
 *  - No mid-run questions — codex exec does not support interactive prompts
 *  - No resume capability — sessions are ephemeral
 *  - guard: 'none' — the sandbox is filesystem-only, does not block network
 */

const KNOWN_MODELS = ['o3', 'o4-mini', 'gpt-4.1', 'codex-mini-latest'];

/** Patterns that match publish commands. */
const PUBLISH_PATTERNS = [
  /\bgit\s+push\b/i,
  /\bp4\s+submit\b/i,
  /\bp4\s+shelve\b/i,
  /\bgh\s+pr\s+create\b/i,
];

function compilePatterns(policy: GuardPolicy): { re: RegExp; source: string }[] {
  const out: { re: RegExp; source: string }[] = [];
  for (const source of policy.deniedCommandPatterns) {
    try {
      out.push({ re: new RegExp(source, 'i'), source });
    } catch {
      // Skip malformed patterns
    }
  }
  return out;
}

function matchesPublishPattern(command: string): { pattern: string } | undefined {
  for (const re of PUBLISH_PATTERNS) {
    if (re.test(command)) {
      return { pattern: re.source };
    }
  }
  return undefined;
}

function matchesDeniedPattern(
  command: string,
  patterns: { re: RegExp; source: string }[],
): { pattern: string } | undefined {
  for (const { re, source } of patterns) {
    if (re.test(command)) {
      return { pattern: source };
    }
  }
  return undefined;
}

/** JSONL event types from `codex exec --json` */
interface CodexThreadStarted {
  type: 'thread.started';
  thread_id: string;
}

interface CodexTurnStarted {
  type: 'turn.started';
}

interface CodexItemStarted {
  type: 'item.started';
  item: CodexItem;
}

interface CodexItemCompleted {
  type: 'item.completed';
  item: CodexItem;
}

interface CodexTurnCompleted {
  type: 'turn.completed';
  usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
  };
}

interface CodexItemBase {
  id: string;
  type: string;
}

interface CodexAgentMessage extends CodexItemBase {
  type: 'agent_message';
  text: string;
}

interface CodexCommandExecution extends CodexItemBase {
  type: 'command_execution';
  command: string;
  aggregated_output: string;
  exit_code: number | null;
  status: 'in_progress' | 'completed' | 'failed';
}

interface CodexThinking extends CodexItemBase {
  type: 'thinking';
  text?: string;
}

type CodexItem = CodexItemBase;

function isAgentMessage(item: CodexItem): item is CodexAgentMessage {
  return item.type === 'agent_message';
}

function isCommandExecution(item: CodexItem): item is CodexCommandExecution {
  return item.type === 'command_execution';
}

function isThinking(item: CodexItem): item is CodexThinking {
  return item.type === 'thinking';
}

type CodexEvent =
  | CodexThreadStarted
  | CodexTurnStarted
  | CodexItemStarted
  | CodexItemCompleted
  | CodexTurnCompleted;

const MAX_RESULT_CHARS = 4000;

function truncateResult(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= MAX_RESULT_CHARS
    ? trimmed
    : `...${trimmed.slice(-MAX_RESULT_CHARS)}`;
}

class CodexSession implements AgentSession {
  readonly id: string;
  readonly events = new AsyncQueue<AgentEvent>();

  readonly #guard: { re: RegExp; source: string }[];
  readonly #proc: ChildProcess;
  readonly #schemaFile: string | undefined;
  #threadId = '';
  #closed = false;

  constructor(
    spec: AgentSpec,
    host: PluginHostApi,
    proc: ChildProcess,
    schemaFile: string | undefined,
  ) {
    this.id = spec.agentId;
    this.#guard = compilePatterns(spec.guard);
    this.#proc = proc;
    this.#schemaFile = schemaFile;

    void this.#pump(host);
  }

  async #pump(host: PluginHostApi): Promise<void> {
    const { stdout, stderr } = this.#proc;
    if (!stdout) {
      this.events.push({ kind: 'error', message: 'codex process has no stdout' });
      this.events.close();
      return;
    }

    // Log stderr for debugging
    if (stderr) {
      stderr.on('data', (data: Buffer) => {
        host.logger.debug('codex stderr', { data: data.toString().slice(0, 500) });
      });
    }

    const rl = createInterface({ input: stdout });

    try {
      for await (const line of rl) {
        if (this.#closed) break;
        if (!line.trim()) continue;

        let event: CodexEvent;
        try {
          event = JSON.parse(line) as CodexEvent;
        } catch {
          host.logger.debug('codex unparseable line', { line: line.slice(0, 200) });
          continue;
        }

        this.#onEvent(event);
      }

      // Wait for process to exit
      await new Promise<void>((resolve) => {
        this.#proc.on('close', resolve);
        if (this.#proc.exitCode !== null) resolve();
      });

      // Emit done if we haven't already
      if (!this.#closed) {
        this.events.push({ kind: 'done' });
      }
    } catch (err) {
      this.events.push({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.events.close();
      await this.#cleanup();
    }
  }

  #onEvent(event: CodexEvent): void {
    switch (event.type) {
      case 'thread.started':
        this.#threadId = event.thread_id;
        // Emit session event early so daemon can re-attach (though codex doesn't support resume)
        this.events.push({ kind: 'session', providerSessionId: event.thread_id });
        break;

      case 'item.started':
        this.#onItemStarted(event.item);
        break;

      case 'item.completed':
        this.#onItemCompleted(event.item);
        break;

      case 'turn.completed':
        if (event.usage) {
          this.events.push({
            kind: 'done',
            usage: {
              inputTokens: event.usage.input_tokens,
              outputTokens: event.usage.output_tokens,
            },
          });
        }
        break;

      // turn.started is informational only
    }
  }

  #onItemStarted(item: CodexItem): void {
    if (isCommandExecution(item)) {
      const command = item.command;

      // Check for publish patterns and emit guardDenied
      const publishMatch = matchesPublishPattern(command);
      if (publishMatch) {
        this.events.push({
          kind: 'guardDenied',
          command,
          pattern: publishMatch.pattern,
        });
      }

      // Check user-configured denied patterns
      const deniedMatch = matchesDeniedPattern(command, this.#guard);
      if (deniedMatch) {
        this.events.push({
          kind: 'guardDenied',
          command,
          pattern: deniedMatch.pattern,
        });
      }

      this.events.push({
        kind: 'tool',
        name: 'shell',
        input: { command },
        status: 'start',
      });
    } else if (isThinking(item) && item.text) {
      this.events.push({ kind: 'thinking', text: item.text });
    }
  }

  #onItemCompleted(item: CodexItem): void {
    if (isAgentMessage(item)) {
      this.events.push({ kind: 'text', text: item.text });
    } else if (isCommandExecution(item)) {
      this.events.push({
        kind: 'tool',
        name: 'shell',
        input: { command: item.command },
        status: item.status === 'completed' ? 'ok' : 'error',
        result: truncateResult(item.aggregated_output),
      });
    } else if (isThinking(item) && item.text) {
      this.events.push({ kind: 'thinking', text: item.text });
    }
  }

  async #cleanup(): Promise<void> {
    if (this.#schemaFile) {
      try {
        await unlink(this.#schemaFile);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  async send(_text: string): Promise<void> {
    // codex exec does not support streaming input
    throw new Error('codex exec does not support mid-run input');
  }

  async respond(_requestId: string, _response: UserResponse): Promise<void> {
    // codex exec does not support mid-run approvals or questions
    throw new Error('codex exec does not support mid-run responses');
  }

  async interrupt(): Promise<void> {
    if (this.#closed) return;
    this.#proc.kill('SIGTERM');
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#proc.kill('SIGKILL');
    this.events.close();
    await this.#cleanup();
  }
}

class CodexAdapter implements AgentAdapter {
  /**
   * Capabilities reflect measured behavior:
   *  - midRunQuestions: false — codex exec runs non-interactively
   *  - toolApproval: false — no pre-execution hook in exec mode
   *  - resume: false — sessions are ephemeral
   *  - interrupt: true — we can kill the process
   *  - steer: false — no streaming input
   *  - structuredOutput: true — supports --output-schema
   *  - customTools: false — codex exec has fixed tool set
   *  - guard: 'none' — sandbox is filesystem-only, does not block network egress
   */
  readonly capabilities = {
    midRunQuestions: false,
    toolApproval: false,
    resume: false,
    interrupt: true,
    steer: false,
    structuredOutput: true,
    customTools: false,
    guard: 'none',
  } as const;

  readonly #host: PluginHostApi;

  constructor(host: PluginHostApi) {
    this.#host = host;
  }

  async probe(): Promise<ProbeResult> {
    const issues: DoctorCheck[] = [];

    const version = await new Promise<string | null>((resolve) => {
      execFile('codex', ['--version'], { windowsHide: true }, (err, stdout) => {
        resolve(err ? null : stdout.trim());
      });
    });

    if (version === null) {
      issues.push({
        id: 'provider.codex.cli',
        status: 'fail',
        detail: 'the `codex` command is not on PATH',
        fix: {
          command: 'npm install -g @openai/codex',
          automatable: false,
          reason: "Installing global software is the user's call.",
        },
      });
      return { available: false, models: KNOWN_MODELS, issues };
    }

    // Check authentication
    const auth = await checkAuth();
    if (auth.kind === 'out') {
      issues.push({
        id: 'provider.codex.auth',
        status: 'fail',
        detail: 'codex is not signed in',
        fix: {
          command: 'codex login',
          automatable: false,
          reason: 'It requires user credentials.',
        },
      });
      return { available: false, version, models: KNOWN_MODELS, issues };
    }

    issues.push({
      id: 'provider.codex.auth',
      status: auth.kind === 'in' ? 'pass' : 'warn',
      detail:
        auth.kind === 'in'
          ? `signed in${auth.account ? ` as ${auth.account}` : ''}`
          : auth.detail,
    });

    return { available: true, version, models: KNOWN_MODELS, issues };
  }

  async start(spec: AgentSpec): Promise<AgentSession> {
    const auth = await checkAuth();
    if (auth.kind === 'out') throw new Error(NOT_LOGGED_IN);

    const args = ['exec', '--json', '--ephemeral'];

    // Working directory
    args.push('-C', spec.cwd);

    // Model selection
    if (spec.model) {
      args.push('-m', spec.model);
    }

    // Sandbox mode - use workspace-write for agents with workspaces
    // Note: this only restricts filesystem, not network (guard: 'none')
    if (!spec.guard.readOnly) {
      args.push('--sandbox', 'workspace-write');
    } else {
      args.push('--sandbox', 'read-only');
    }

    // Output schema for structured output
    let schemaFile: string | undefined;
    if (spec.outputSchema) {
      const tempDir = join(tmpdir(), 'pied-codex');
      await mkdir(tempDir, { recursive: true });
      schemaFile = join(tempDir, `schema-${randomUUID()}.json`);
      await writeFile(schemaFile, JSON.stringify(spec.outputSchema));
      args.push('--output-schema', schemaFile);
    }

    // The task prompt
    args.push(spec.task);

    this.#host.logger.debug('starting codex', { args });

    const proc = spawn('codex', args, {
      cwd: spec.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    return new CodexSession(spec, this.#host, proc, schemaFile);
  }
}

export default defineProvider({
  createAdapter(host: PluginHostApi): AgentAdapter {
    return new CodexAdapter(host);
  },
});
