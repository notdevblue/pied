import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * A scriptable provider for tests.
 *
 * Exercising the engine against a real coding agent would be slow, costly, and
 * non-deterministic, so this plugin replays a fixed script of AgentEvents
 * instead. It is a real plugin loaded through the real loader, so the contract
 * itself is still under test — only the model is faked.
 *
 * The script comes from PIED_FAKE_SCRIPT (JSON array). Step kinds:
 *   {kind:'session', providerSessionId}
 *   {kind:'text', text}
 *   {kind:'ask', question, options?}   -> blocks until respond()
 *   {kind:'approve', command}          -> a permission prompt; blocks until respond()
 *   {kind:'write', path, content}      -> writes a file inside the workspace
 *   {kind:'bash', command}             -> evaluated against the guard policy
 *   {kind:'call', name, input}         -> calls a host tool the engine handed us
 *   {kind:'done', structuredOutput?}   -> structuredOutput drives orchestrator tests
 *
 * PIED_FAKE_SCRIPT_ORCHESTRATOR overrides the script for a read-only session, so
 * one test run can drive the orchestrator and its workers differently.
 * PIED_FAKE_SCRIPT_SEND scripts the turn a `send` starts, which is how a test
 * drives a second turn of a conversation instead of only seeing that one arrived.
 *
 * PIED_FAKE_NO_CONVERSE=1 drops `customTools` and `steer`, which is what a
 * weaker provider looks like — `codex` is exactly this shape. The engine then
 * takes the output-schema route, so both orchestrator paths are testable without
 * branching on a provider id anywhere in the core.
 */

class Queue {
  #items = [];
  #waiter;
  #closed = false;
  push(item) {
    if (this.#closed) return;
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w({ value: item, done: false });
      return;
    }
    this.#items.push(item);
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w({ value: undefined, done: true });
    }
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.#waiter = resolve;
        });
      },
    };
  }
}

function loadScript(readOnly) {
  const raw = readOnly
    ? (process.env['PIED_FAKE_SCRIPT_ORCHESTRATOR'] ?? process.env['PIED_FAKE_SCRIPT'])
    : process.env['PIED_FAKE_SCRIPT'];
  if (!raw) return [{ kind: 'session', providerSessionId: 'fake-session' }, { kind: 'done' }];
  return JSON.parse(raw);
}

class FakeSession {
  constructor(spec) {
    this.id = spec.agentId;
    this.events = new Queue();
    this.spec = spec;
    this.pending = new Map();
    this.nextId = 1;
    void this.#run();
  }

  async #run() {
    try {
      // A screening session, which the engine names `screen-<uuid>`. It answers
      // once with whatever PIED_FAKE_SCREEN says and stops. Not scripted through
      // PIED_FAKE_SCRIPT: a screener replaying the worker's script would make
      // every screening test also a worker test.
      if (this.spec.agentId.startsWith('review-')) {
        const raw = process.env['PIED_FAKE_REVIEW'];
        this.events.push({
          kind: 'done',
          ...(raw === undefined ? {} : { structuredOutput: JSON.parse(raw) }),
        });
        return;
      }
      if (this.spec.agentId.startsWith('screen-')) {
        const raw = process.env['PIED_FAKE_SCREEN'];
        this.events.push({
          kind: 'done',
          ...(raw === undefined ? {} : { structuredOutput: JSON.parse(raw) }),
        });
        return;
      }
      // A resumed session echoes what it was told rather than replaying the
      // original script, which is what lets a test see that the engine really
      // re-attached and with which task text. PIED_FAKE_SCRIPT_RESUME gives a
      // test steps to run after that echo — without it, a resumed session could
      // never be scripted, and a bug that only shows on the recovery path would
      // have nothing to reproduce it.
      if (this.spec.resume) {
        this.events.push({
          kind: 'session',
          providerSessionId: this.spec.resume.providerSessionId,
        });
        this.events.push({ kind: 'text', text: `resumed: ${this.spec.task}` });
        const scripted = process.env['PIED_FAKE_SCRIPT_RESUME'];
        if (scripted) {
          await this.#steps(JSON.parse(scripted));
          return;
        }
        // Leaves a change behind so the resumed turn lands in review rather
        // than "finished with nothing", which is what a real one would do.
        const target = join(this.spec.cwd, 'resumed.txt');
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, 'picked back up\n', 'utf8');
        this.events.push({ kind: 'tool', name: 'Write', input: { path: 'resumed.txt' }, status: 'ok' });
        this.events.push({ kind: 'done' });
        return;
      }
      // Report what the engine handed us so a test can assert that contributed
      // tools and MCP servers actually reach a session, rather than only being
      // collected by the registry.
      this.events.push({
        kind: 'text',
        text: `spec.tools=${(this.spec.tools ?? []).map((t) => t.definition.name).join(',')} spec.mcpServers=${Object.keys(this.spec.mcpServers ?? {}).join(',')}`,
      });
      await this.#steps(loadScript(this.spec.guard.readOnly === true));
    } catch (err) {
      this.events.push({ kind: 'error', message: String(err) });
    }
  }

  /** One script, whether it came from a fresh start or from a resume. */
  async #steps(script) {
    try {
      for (const step of script) {
        switch (step.kind) {
          case 'session':
            this.events.push({
              kind: 'session',
              providerSessionId: step.providerSessionId,
              // A real provider reports what it resolved, which is not always
              // what the spec asked for; `model` lets a test drive that apart.
              ...(step.model === undefined ? {} : { model: step.model }),
            });
            break;
          case 'text':
            this.events.push({ kind: 'text', text: step.text });
            break;
          case 'write': {
            const target = join(this.spec.cwd, step.path);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, step.content, 'utf8');
            this.events.push({ kind: 'tool', name: 'Write', input: { path: step.path }, status: 'ok' });
            break;
          }
          case 'bash': {
            let denied = false;
            for (const source of this.spec.guard.deniedCommandPatterns) {
              let re;
              try {
                re = new RegExp(source, 'i');
              } catch {
                continue;
              }
              if (re.test(step.command)) {
                this.events.push({ kind: 'guardDenied', command: step.command, pattern: source });
                denied = true;
                break;
              }
            }
            if (!denied) {
              this.events.push({
                kind: 'tool',
                name: 'Bash',
                input: { command: step.command },
                status: 'ok',
              });
            }
            break;
          }
          case 'approve': {
            const requestId = `req-${this.nextId++}`;
            const answered = new Promise((resolve) => this.pending.set(requestId, resolve));
            this.events.push({
              kind: 'approve',
              requestId,
              tool: step.tool ?? 'Bash',
              input: step.input ?? { command: step.command },
            });
            const decision = await answered;
            this.events.push({ kind: 'text', text: `permission: ${decision}` });
            break;
          }
          case 'ask': {
            const requestId = `req-${this.nextId++}`;
            const answered = new Promise((resolve) => this.pending.set(requestId, resolve));
            this.events.push({
              kind: 'ask',
              requestId,
              question: step.question,
              ...(step.options ? { options: step.options } : {}),
            });
            const answer = await answered;
            this.events.push({ kind: 'text', text: `acknowledged: ${answer}` });
            break;
          }
          // A host tool, run for real. Registering one is not the same as the
          // model being able to call it, and the conversational orchestrator
          // proposes its plan this way — so a test that never calls a tool would
          // not be testing that path at all.
          case 'call': {
            const tool = (this.spec.tools ?? []).find((t) => t.definition.name === step.name);
            if (!tool) {
              this.events.push({ kind: 'text', text: `no such tool: ${step.name}` });
              break;
            }
            this.events.push({ kind: 'tool', name: step.name, input: step.input, status: 'start' });
            try {
              const result = await tool.run(step.input);
              this.events.push({
                kind: 'tool',
                name: step.name,
                input: step.input,
                status: 'ok',
                result: JSON.stringify(result),
              });
            } catch (err) {
              this.events.push({
                kind: 'tool',
                name: step.name,
                input: step.input,
                status: 'error',
                result: String(err),
              });
            }
            break;
          }
          case 'done':
            this.events.push({
              kind: 'done',
              ...(step.structuredOutput === undefined
                ? {}
                : { structuredOutput: step.structuredOutput }),
            });
            break;
          default:
            break;
        }
      }
    } catch (err) {
      this.events.push({ kind: 'error', message: String(err) });
    }
  }

  /**
   * A follow-up turn.
   *
   * The echo is what lets a test see *which* message arrived and in what order,
   * which is the whole question when several were queued behind one turn. The
   * `done` after it is what makes it a turn rather than a monologue — without it
   * the engine would never learn the session went idle again.
   */
  async send(text) {
    this.events.push({ kind: 'text', text: `received: ${text}` });
    const scripted = process.env['PIED_FAKE_SCRIPT_SEND'];
    if (scripted) {
      await this.#steps(JSON.parse(scripted));
      return;
    }
    this.events.push({ kind: 'done' });
  }

  async respond(requestId, response) {
    const resolve = this.pending.get(requestId);
    if (!resolve) throw new Error(`no pending request ${requestId}`);
    this.pending.delete(requestId);
    resolve(response.type === 'answer' ? response.text : response.type);
  }

  async interrupt() {}

  async close() {
    for (const [, resolve] of this.pending) resolve('closed');
    this.pending.clear();
    this.events.close();
  }
}

export default {
  apiVersion: 1,
  createAdapter() {
    // Both halves move together, because together they are what the engine reads
    // as "this provider can hold a conversation". Splitting them here would let a
    // test pass against a combination no real provider has.
    const converse = process.env['PIED_FAKE_NO_CONVERSE'] !== '1';
    return {
      capabilities: {
        midRunQuestions: true,
        toolApproval: true,
        // Off by default so the restart test still sees an unrevivable agent
        // become ORPHANED. Park needs the opposite, and refuses without it.
        resume: process.env['PIED_FAKE_RESUME'] === '1',
        interrupt: true,
        steer: converse,
        structuredOutput: true,
        customTools: converse,
        guard: 'native',
      },
      async probe() {
        return { available: true, version: 'fake-1', models: ['fake-model'], issues: [] };
      },
      async start(spec) {
        return new FakeSession(spec);
      },
    };
  },
};
