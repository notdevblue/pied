import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Command, ClientMessage, Origin, ServerMessage } from '@pied/shared';
import { DEFAULT_HOST, PIED_VERSION } from '@pied/shared';
import { toPiedError } from './bus.js';
import { staleConfigKeys } from './config.js';
import { piedHome } from './paths.js';
import { registerProject } from './projects.js';
import type { Runtime } from './runtime.js';

export interface DaemonOptions {
  readonly runtime: Runtime;
  readonly port?: number;
  readonly host?: string;
  /** The user named this port, so do not step past it when it is busy. */
  readonly portExplicit?: boolean;
  /** Directory of the built web SPA. Optional — the daemon is fully usable headless. */
  readonly webDir?: string;
}

/** How far to walk looking for a free port before giving up. */
const PORT_SEARCH_SPAN = 64;

const TEXT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** Only `web` and `cli` may hold the human gates; `mcp` is the restricted surface. */
const SURFACES: readonly Origin[] = ['web', 'cli', 'mcp'];

export function tokenPath(): string {
  return join(piedHome(), 'daemon.token');
}

/**
 * Shared secret for local clients.
 *
 * It lives in PIED_HOME, outside every agent workspace, so a worker confined to
 * its workspace cannot read it and talk to the daemon. This raises the bar; it
 * is not a security boundary against a user-level attacker, who could simply run
 * `git push` themselves. The gates that matter are enforced in CommandBus.
 */
export function ensureToken(): string {
  const p = tokenPath();
  if (existsSync(p)) return readFileSync(p, 'utf8').trim();
  mkdirSync(piedHome(), { recursive: true });
  const token = randomBytes(24).toString('hex');
  writeFileSync(p, token, { mode: 0o600 });
  return token;
}

export class Daemon {
  readonly #runtime: Runtime;
  #port: number;
  readonly #portExplicit: boolean;
  readonly #host: string;
  readonly #webDir: string | undefined;
  readonly #token: string;
  readonly #startedAt = new Date().toISOString();
  #http: Server | undefined;
  #wss: WebSocketServer | undefined;

  constructor(opts: DaemonOptions) {
    this.#runtime = opts.runtime;
    this.#port = opts.port ?? opts.runtime.config.port;
    this.#portExplicit = opts.portExplicit ?? false;
    this.#host = opts.host ?? DEFAULT_HOST;
    this.#webDir = opts.webDir;
    this.#token = ensureToken();
  }

  /**
   * Any web page can open a WebSocket to 127.0.0.1 — a site you happen to be
   * visiting could otherwise drive this daemon. Browsers always send `Origin` on
   * a cross-origin WebSocket, so rejecting a foreign one closes that hole.
   * Non-browser clients (the CLI, the MCP server) send no Origin and are
   * authenticated by the token instead.
   */
  #originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) return true;
    return (
      origin === `http://${this.#host}:${this.#port}` ||
      origin === `http://localhost:${this.#port}` ||
      origin === `http://127.0.0.1:${this.#port}`
    );
  }

  async start(): Promise<{ port: number; host: string }> {
    const http = createServer((req, res) => this.#serve(req, res));
    const wss = new WebSocketServer({ noServer: true });

    http.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://${this.#host}`);
      const token = url.searchParams.get('token');
      const surface = (url.searchParams.get('surface') ?? 'web') as Origin;

      if (!this.#originAllowed(req.headers.origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (token !== this.#token || !SURFACES.includes(surface)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.#onConnection(ws, surface));
    });

    this.#http = http;
    this.#wss = wss;

    this.#port = await this.#listen(http);

    // Record where this project answers, so another surface can find it without
    // being told. The registry is written after the bind succeeds — a port we
    // failed to take is not a port anyone should be sent to.
    registerProject(this.#runtime.projectDir, this.#port);

    this.#runtime.logger.info('daemon listening', {
      url: `http://${this.#host}:${this.#port}`,
      project: this.#runtime.projectDir,
      web: this.#webDir ? 'served' : 'headless',
    });
    return { port: this.#port, host: this.#host };
  }

  /**
   * Bind, and step forward if something already holds the port.
   *
   * A reserved port is a reservation, not a guarantee: anything on the machine
   * may be sitting on it. Failing outright would strand a project whose number
   * was claimed by an unrelated process months ago. An explicit `--port` is not
   * stepped over — the user naming a port means that port or an error.
   */
  async #listen(http: Server): Promise<number> {
    const first = this.#port;
    for (let port = first; port < first + PORT_SEARCH_SPAN; port++) {
      try {
        await new Promise<void>((res, rej) => {
          const onError = (err: Error): void => rej(err);
          http.once('error', onError);
          http.listen(port, this.#host, () => {
            http.removeListener('error', onError);
            res();
          });
        });
        return port;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EADDRINUSE' || this.#portExplicit) throw err;
      }
    }
    throw new Error(
      `no free port in ${first}..${first + PORT_SEARCH_SPAN - 1} for ${this.#runtime.projectDir}`,
    );
  }

  /**
   * A new client gets the full picture, not just what happens next.
   *
   * `hello` carries the derived snapshot and the log position, and the client
   * can pull everything before it with `query.events`. That is what makes
   * "dispatch from the CLI, open the browser hours later, see the whole run"
   * work without any special-casing.
   */
  #onConnection(ws: WebSocket, surface: Origin): void {
    const send = (msg: ServerMessage): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    };

    void this.#runtime.engine.status().then((snapshot) => {
      send({ kind: 'hello', version: PIED_VERSION, snapshot, lastSeq: this.#runtime.log.lastSeq() });
    });

    const unsubscribe = this.#runtime.log.subscribe((stored) => send({ kind: 'event', stored }));
    ws.on('close', unsubscribe);

    ws.on('message', (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return;
      }
      if (msg.kind !== 'command') return;
      void this.#dispatch(msg.id, msg.command, surface, send);
    });
  }

  async #dispatch(
    id: string,
    command: Command,
    surface: Origin,
    send: (m: ServerMessage) => void,
  ): Promise<void> {
    try {
      const data = await this.#runtime.bus.execute(command, surface);
      send({ kind: 'result', id, ok: true, data });
    } catch (err) {
      send({ kind: 'result', id, ok: false, error: toPiedError(err) });
    }
  }

  #serve(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://${this.#host}`);

    if (url.pathname === '/health') {
      // projectDir is part of the health check on purpose. The port is global
      // but a daemon serves exactly one project, so a client that skipped this
      // could silently drive the wrong repository.
      // The same kind of fact as startedAt, for the configuration rather than the
      // build: which settings this process is honouring that the file no longer
      // says. Only this process can answer it — the snapshot it booted with is in
      // memory and nowhere else, which is why `pied doctor` reading the file could
      // not see the gap and reported itself fixed.
      //
      // Key names and never values. A diagnosis needs to say which setting went
      // stale; nothing needs the contents of a configuration from an endpoint that
      // asks for no token. Omitted entirely when the answer is not knowable, so a
      // client cannot read silence as "current".
      const stale = staleConfigKeys(this.#runtime.config, this.#runtime.projectDir);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        // startedAt so a client can tell this daemon is older than the build
        // on disk — it holds its engine and its plugins in memory, so a rebuild
        // reaches it only through a restart.
        JSON.stringify({
          ok: true,
          version: PIED_VERSION,
          projectDir: this.#runtime.projectDir,
          startedAt: this.#startedAt,
          ...(stale === undefined ? {} : { staleConfigKeys: stale }),
        }),
      );
      return;
    }

    // The SPA is served by this daemon, so it may read the token — but only
    // when the request is same-origin. A page from anywhere else gets nothing.
    if (url.pathname === '/session') {
      if (!this.#originAllowed(req.headers.origin)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'origin.forbidden', message: 'cross-origin request' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ token: this.#token, port: this.#port }));
      return;
    }

    if (!this.#webDir) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 'web.notBuilt',
          message: 'the web UI is not built in this install',
          hint: 'Run `npm run build -w @pied/web`, or use the CLI — every command works headless.',
        }),
      );
      return;
    }

    // Serve the SPA; unknown paths fall back to index.html for client routing.
    const rel = url.pathname === '/' ? 'index.html' : normalize(url.pathname).replace(/^[/\\]+/, '');
    const candidate = resolve(this.#webDir, rel);
    const file = candidate.startsWith(resolve(this.#webDir)) && existsSync(candidate)
      ? candidate
      : join(this.#webDir, 'index.html');

    if (!existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': TEXT_TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  }

  async stop(): Promise<void> {
    this.#wss?.clients.forEach((c) => c.terminate());
    this.#wss?.close();
    await new Promise<void>((res) => {
      if (!this.#http) return res();
      this.#http.close(() => res());
    });
  }

  get token(): string {
    return this.#token;
  }
}
