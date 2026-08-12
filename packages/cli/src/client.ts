import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import WebSocket from 'ws';
import { daemonLogFile, ensureToken } from '@pied/core';
import type {
  ClientMessage,
  Command,
  CommandResults,
  DomainEvent,
  PiedError,
  ServerMessage,
  StoredEvent,
} from '@pied/shared';
import { DEFAULT_HOST } from '@pied/shared';

export class CliError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly exitCode: number;
  constructor(err: PiedError, exitCode = 1) {
    super(err.message);
    this.code = err.code;
    if (err.hint !== undefined) this.hint = err.hint;
    this.exitCode = exitCode;
  }
}

export interface ClientOptions {
  readonly port: number;
  readonly host?: string;
  /** Start the daemon if it is not answering. */
  readonly autoStart?: boolean;
  readonly projectDir: string;
}

interface Health {
  readonly ok: boolean;
  readonly version: string;
  readonly projectDir: string;
  // `/health` has always sent this; it went unread until a caller wanted to say
  // "the daemon you are talking to booted before the build on disk".
  readonly startedAt?: string;
}

async function health(host: string, port: number): Promise<Health | undefined> {
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as Health;
  } catch {
    return undefined;
  }
}

async function isUp(host: string, port: number): Promise<boolean> {
  return (await health(host, port)) !== undefined;
}

function daemonEntry(): string {
  // .../packages/cli/dist/client.js -> .../packages/cli/dist/bin.js
  return resolve(dirname(fileURLToPath(import.meta.url)), 'bin.js');
}

/**
 * Bring the daemon up if it is not already answering.
 *
 * Auto-starting keeps unattended setup to a single command: an agent can run
 * `pied dispatch ...` on a cold machine without first being told to start a
 * background service. The child is detached so it outlives this process.
 */
async function autoStartDaemon(host: string, port: number, projectDir: string): Promise<void> {
  // Keep the output. A detached daemon has no terminal, so discarding stderr
  // leaves nothing to look at when it misbehaves — and the auto-started one is
  // exactly the daemon nobody is watching.
  const logPath = daemonLogFile();
  mkdirSync(dirname(logPath), { recursive: true });
  try {
    // Cheap rotation: a log nobody prunes eventually fills the disk.
    if (statSync(logPath).size > 5 * 1024 * 1024) {
      renameSync(logPath, `${logPath}.1`);
    }
  } catch {
    // No log yet.
  }
  const log = openSync(logPath, 'a');

  const child = spawn(process.execPath, [daemonEntry(), 'daemon'], {
    cwd: projectDir,
    detached: true,
    stdio: ['ignore', log, log],
    windowsHide: true,
  });
  child.unref();
  closeSync(log);

  for (let i = 0; i < 60; i++) {
    if (await isUp(host, port)) return;
    await delay(250);
  }
  throw new CliError({
    code: 'daemon.startTimeout',
    message: `daemon did not come up on ${host}:${port} within 15s`,
    hint: `Check \`pied logs\` (${daemonLogFile()}), or run \`pied daemon\` in a terminal to watch it start.`,
  });
}

export class DaemonClient {
  readonly #url: string;
  readonly #host: string;
  readonly #port: number;
  readonly #projectDir: string;
  readonly #autoStart: boolean;
  #ws: WebSocket | undefined;
  #startedAt: string | undefined;
  #nextId = 1;
  readonly #waiting = new Map<string, (m: ServerMessage) => void>();

  constructor(opts: ClientOptions) {
    this.#host = opts.host ?? DEFAULT_HOST;
    this.#port = opts.port;
    this.#projectDir = opts.projectDir;
    this.#autoStart = opts.autoStart ?? true;
    // The CLI identifies as the `cli` surface, which is one of the two allowed
    // to hold the human gates. MCP connects to the same daemon as `mcp`.
    this.#url = `ws://${this.#host}:${this.#port}/ws?surface=cli&token=${ensureToken()}`;
  }

  async connect(): Promise<void> {
    let live = await health(this.#host, this.#port);
    if (!live) {
      if (!this.#autoStart) {
        throw new CliError({
          code: 'daemon.down',
          message: `no daemon on ${this.#host}:${this.#port}`,
          hint: 'Start it with `pied daemon`.',
        });
      }
      await autoStartDaemon(this.#host, this.#port, this.#projectDir);
      live = await health(this.#host, this.#port);
    }

    // A daemon serves one project, but the port is global. Talking to the wrong
    // one would run commands against a repository the user never named — fail
    // loudly instead, and say how to run two projects side by side.
    if (live && resolve(live.projectDir) !== resolve(this.#projectDir)) {
      throw new CliError({
        code: 'daemon.otherProject',
        message: `the daemon on port ${this.#port} is serving ${live.projectDir}, not ${this.#projectDir}`,
        hint: `Run this project's daemon on another port: \`pied --port <n> daemon\`, or set "port" in its pied.config.json.`,
      });
    }

    // The final `live`, after any auto-start: a daemon this call just spawned is
    // running the current build, so its `startedAt` reads as fresh below and no
    // notice fires — only a daemon that was already up and older does.
    this.#startedAt = live?.startedAt;

    await new Promise<void>((res, rej) => {
      const ws = new WebSocket(this.#url);
      ws.once('open', () => {
        this.#ws = ws;
        res();
      });
      ws.once('error', (err: Error) =>
        rej(
          new CliError({
            code: 'daemon.connect',
            message: err.message,
            hint: 'Is another Pied daemon running on this port with a different token? Delete PIED_HOME/daemon.token and retry.',
          }),
        ),
      );
      ws.on('close', () => {
        // A reply that can no longer arrive has to settle the promise waiting for
        // it. `pied stop` makes that ordinary rather than exceptional — the daemon
        // answers and then closes the socket the answer came over — but the same
        // window is what left a one-shot command hanging on a daemon that died
        // mid-command, with nothing to print and no exit code.
        for (const [id, settle] of this.#waiting) {
          settle({
            kind: 'result',
            id,
            ok: false,
            error: {
              code: 'daemon.closed',
              message: 'the daemon closed the connection before answering',
              hint: `Check \`pied logs\` (${daemonLogFile()}).`,
            },
          });
        }
        this.#waiting.clear();
        for (const h of this.#closeHandlers) h();
      });
      ws.on('message', (raw) => {
        let msg: ServerMessage;
        try {
          msg = JSON.parse(String(raw)) as ServerMessage;
        } catch {
          return;
        }
        if (msg.kind === 'result') {
          this.#waiting.get(msg.id)?.(msg);
          this.#waiting.delete(msg.id);
        }
        for (const h of this.#eventHandlers) h(msg);
      });
    });
  }

  /** When the daemon this connected to booted, or undefined if it did not say. */
  get daemonStartedAt(): string | undefined {
    return this.#startedAt;
  }

  readonly #eventHandlers: ((m: ServerMessage) => void)[] = [];
  readonly #closeHandlers: (() => void)[] = [];

  onMessage(handler: (m: ServerMessage) => void): void {
    this.#eventHandlers.push(handler);
  }

  /**
   * Fires when the daemon goes away.
   *
   * A one-shot command never needs this — it has already printed and exited.
   * A long-lived surface does: a TUI that keeps drawing a snapshot from twenty
   * minutes ago, because nothing told it the socket died, is worse than one
   * that says so.
   */
  onClose(handler: () => void): void {
    this.#closeHandlers.push(handler);
  }

  async execute<C extends Command>(command: C): Promise<CommandResults[C['type']]> {
    const ws = this.#ws;
    if (!ws) throw new Error('not connected');
    const id = String(this.#nextId++);
    const msg: ClientMessage = { kind: 'command', id, command };

    const result = await new Promise<ServerMessage>((res) => {
      this.#waiting.set(id, res);
      ws.send(JSON.stringify(msg));
    });

    if (result.kind !== 'result') throw new Error('unexpected message');
    if (!result.ok) throw new CliError(result.error);
    return result.data as CommandResults[C['type']];
  }

  /** Replay history then keep streaming. Used by `pied attach`. */
  async streamEvents(
    sinceSeq: number,
    onEvent: (e: StoredEvent<DomainEvent>) => void,
  ): Promise<void> {
    const { events } = await this.execute({ type: 'query.events', sinceSeq });
    let last = sinceSeq;
    for (const e of events) {
      onEvent(e);
      last = e.seq;
    }
    this.onMessage((m) => {
      if (m.kind === 'event' && m.stored.seq > last) {
        last = m.stored.seq;
        onEvent(m.stored);
      }
    });
  }

  close(): void {
    const ws = this.#ws;
    if (!ws) return;
    this.#ws = undefined;
    ws.removeAllListeners();
    // terminate() rather than close(): a one-shot command has nothing left to
    // say, and skipping the close handshake lets the process exit immediately.
    ws.terminate();
  }
}
