import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentSpec, Logger, PluginHostApi } from '@pied/plugin-api';
import { ClaudeSession } from '../src/index.js';
import { ProviderOutput } from '../src/output.js';
import { tapStdout, type SpawnClaude, type SpawnFor } from '../src/spawn.js';

/**
 * Reopening a session the CLI never managed to start.
 *
 * The real SDK runs here — a scripted `spawnClaudeCodeProcess` is the only fake,
 * so the transport, its line parser and the way the SyntaxError travels out of
 * `for await` are all the genuine article. That is the point: a test that
 * fabricated the error would pass whether or not it survives the trip, and the
 * SDK not wrapping it is the one thing the retry predicate must not assume.
 */

const INIT = '{"type":"system","subtype":"init","session_id":"sess-1","model":"claude-opus-4-5"}\n';
const RESULT =
  '{"type":"result","subtype":"success","usage":{"input_tokens":9,"output_tokens":3},' +
  '"total_cost_usd":0.02}\n';
const NOTICE = 'Claude configuration file is invalid: unexpected end of input\n';

interface LogLine {
  readonly msg: string;
  readonly meta: Record<string, unknown>;
}

function fakeHost(): { host: PluginHostApi; errors: LogLine[] } {
  const errors: LogLine[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (msg, meta) => errors.push({ msg, meta: meta ?? {} }),
  };
  return {
    errors,
    host: {
      logger,
      config: {},
      secrets: { get: async () => undefined },
      paths: { projectDir: '.', pluginDir: '.', dataDir: '.', cacheDir: '.' },
    },
  };
}

const spec: AgentSpec = {
  agentId: 'agent-1',
  task: 'do the thing',
  cwd: process.cwd(),
  model: 'opus',
  guard: {
    workspaceRoot: process.cwd(),
    deniedCommandPatterns: ['git\\s+push'],
    denyWritesOutsideWorkspace: true,
    readOnly: false,
  },
};

/**
 * One scripted CLI process per element: the chunks it writes on stdout, then EOF.
 *
 * stdout goes through the real `tapStdout`, so what the session later reports is
 * what the tap actually recorded rather than something the fake handed it.
 */
function scripted(scripts: string[][]): {
  spawnFor: SpawnFor;
  started: () => number;
  written: () => string[];
} {
  let started = 0;
  const written: string[] = [];
  const spawnFor: SpawnFor = (out: ProviderOutput) => {
    const chunks = scripts[Math.min(started, scripts.length - 1)] ?? [];
    const index = started++;
    const spawn: SpawnClaude = () =>
      process_(chunks, out, (data) => {
        written[index] = (written[index] ?? '') + data;
      });
    return spawn;
  };
  return { spawnFor, started: () => started, written: () => written };
}

function process_(
  chunks: string[],
  out: ProviderOutput,
  onStdin: (data: string) => void,
): ReturnType<SpawnClaude> {
  const events = new EventEmitter();
  let exitCode: number | null = null;

  const raw = new PassThrough();
  const stdout = raw.pipe(tapStdout(out));
  stdout.on('end', () => {
    // Set before the event is emitted: `waitForExit` short-circuits on the code,
    // which is what keeps the test from depending on listener ordering.
    exitCode = 0;
    setImmediate(() => events.emit('exit', 0, null));
  });
  for (const chunk of chunks) raw.write(chunk);
  raw.end();

  const stdin = new PassThrough();
  stdin.on('data', (data: Buffer) => onStdin(data.toString()));

  return {
    stdin,
    stdout,
    get killed(): boolean {
      return false;
    },
    get exitCode(): number | null {
      return exitCode;
    },
    kill: () => {
      exitCode = 0;
      return true;
    },
    on: (event, listener) => void events.on(event, listener as never),
    once: (event, listener) => void events.once(event, listener as never),
    off: (event, listener) => void events.off(event, listener as never),
  };
}

async function drain(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

describe('a session the CLI fumbles on its way up', () => {
  it('reopens it and the agent never learns anything went wrong', async () => {
    const { host, errors } = fakeHost();
    const { spawnFor, started, written } = scripted([[NOTICE], [INIT, RESULT]]);

    const session = new ClaudeSession(spec, host, spawnFor);
    // Sent in the same synchronous block as the construction, so it is recorded
    // before the first attempt can have advanced a single tick — this is the
    // window where a message exists and the session id does not.
    await session.send('and also this');
    const events = await drain(session.events);

    expect(started()).toBe(2);
    expect(events.map((e) => e.kind)).toEqual(['session', 'done']);
    expect(events[0]).toMatchObject({ providerSessionId: 'sess-1' });

    // A reopened attempt is a new process with no memory, so everything it has
    // not heard has to be asked again — the task and anything sent before the
    // session id arrived.
    expect(written()).toHaveLength(2);
    for (const stdin of written()) {
      expect(stdin).toContain('do the thing');
      expect(stdin).toContain('and also this');
    }

    // The reopen is silent to the core and loud in the daemon log — that is the
    // whole trade, and a retry that left no trace would be its own blind spot.
    expect(errors).toHaveLength(1);
    expect(errors[0]?.meta).toMatchObject({ agentId: 'agent-1', attempt: 1, retrying: true });
    expect(String(errors[0]?.meta['stdout'])).toContain('Claude configuration file is invalid');
  });

  it('gives up after the budget and says what it saw', async () => {
    const { host, errors } = fakeHost();
    const { spawnFor, started } = scripted([[NOTICE]]);

    const events = await drain(new ClaudeSession(spec, host, spawnFor).events);

    // Two reopens, three attempts, then FAILED — the same budget the core spends
    // on a failing validation.
    expect(started()).toBe(3);
    expect(errors.map((e) => e.meta['retrying'])).toEqual([true, true, false]);

    expect(events).toHaveLength(1);
    const failure = events[0] as { kind: string; message: string };
    expect(failure.kind).toBe('error');
    expect(failure.message).toContain('Claude configuration file is invalid');
    expect(failure.message).toContain('3 attempts');
    expect(failure.message).toContain('pied logs');
  });

  it('will not reopen once the session id is out, but still records the output', async () => {
    const { host, errors } = fakeHost();
    // The notice arrives after `init`, so the core already has a session id it
    // made durable. A second CLI process would make that id a lie.
    const { spawnFor, started } = scripted([[INIT, NOTICE], [INIT, RESULT]]);

    const events = await drain(new ClaudeSession(spec, host, spawnFor).events);

    expect(started()).toBe(1);
    expect(events.map((e) => e.kind)).toEqual(['session', 'error']);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.meta).toMatchObject({ retrying: false, providerSessionId: 'sess-1' });
    expect(String(errors[0]?.meta['stdout'])).toContain('Claude configuration file is invalid');
  });

  it('lets a session that cannot be spawned at all refuse to start', () => {
    // Not an error event on a session that then ends: there is no session. The
    // core turns a rejected `start()` into the same `agent.error` and FAILED
    // without first recording that the agent ran.
    const { host, errors } = fakeHost();
    const spawnFor: SpawnFor = () => () => {
      throw new Error('Failed to spawn Claude Code process: ENOENT');
    };

    expect(() => new ClaudeSession(spec, host, spawnFor)).toThrow('ENOENT');
    expect(errors).toHaveLength(0);
  });

  it('leaves a failure that is not about unreadable output exactly as it was', async () => {
    const { host, errors } = fakeHost();
    // Valid stream-json that ends without a result: the process died mid-turn.
    // Nothing was unreadable, so there is no reopen and no diagnostic to write.
    const { spawnFor, started } = scripted([
      ['{"type":"system","subtype":"init","session_id":"sess-1"}\n', '{"type":"nonsense"'],
    ]);

    const events = await drain(new ClaudeSession(spec, host, spawnFor).events);

    expect(started()).toBe(1);
    expect(events.map((e) => e.kind)).toEqual(['session', 'error']);
    // A truncated protocol line is still a SyntaxError, so it is reported as
    // unreadable output — the tap simply has nothing to add.
    expect(errors).toHaveLength(1);
    expect(errors[0]?.meta['stdout']).toBeUndefined();
  });
});
