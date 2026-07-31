import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentSnapshot,
  ClientMessage,
  Command,
  CommandResults,
  DomainEvent,
  PiedError,
  ServerMessage,
  StatusSnapshot,
  StoredEvent,
} from '@pied/shared';

/**
 * The browser is an observer that can come and go.
 *
 * On connect the daemon sends a snapshot, and we pull the whole event log
 * behind it before tailing live. That is what makes "dispatch from the CLI, open
 * the browser three hours later" show the entire run rather than only what
 * happens from now on.
 */

export interface DaemonState {
  readonly connected: boolean;
  readonly error: string | undefined;
  readonly snapshot: StatusSnapshot;
  readonly events: readonly StoredEvent<DomainEvent>[];
}

/**
 * What the UI renders before `hello` arrives.
 *
 * Every list here must exist and be empty rather than absent — the components
 * read `.length` on first paint, well before the daemon has answered.
 */
const EMPTY: StatusSnapshot = { agents: [], plans: [], approvals: [], capacity: null };

export function useDaemon(): DaemonState & {
  execute: <C extends Command>(command: C) => Promise<CommandResults[C['type']]>;
} {
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<StatusSnapshot>(EMPTY);
  const [events, setEvents] = useState<StoredEvent<DomainEvent>[]>([]);

  const ws = useRef<WebSocket | null>(null);
  const nextId = useRef(1);
  const waiting = useRef(new Map<string, (m: ServerMessage) => void>());

  const execute = useCallback(<C extends Command>(command: C): Promise<CommandResults[C['type']]> => {
    const socket = ws.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('not connected to the daemon'));
    }
    const id = String(nextId.current++);
    const msg: ClientMessage = { kind: 'command', id, command };
    return new Promise((resolve, reject) => {
      waiting.current.set(id, (m) => {
        if (m.kind !== 'result') return;
        if (m.ok) resolve(m.data as CommandResults[C['type']]);
        else reject(new PiedRequestError(m.error));
      });
      socket.send(JSON.stringify(msg));
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    let socket: WebSocket | undefined;

    void (async () => {
      try {
        const res = await fetch('/session');
        if (!res.ok) throw new Error(`daemon refused the session request (${res.status})`);
        const { token } = (await res.json()) as { token: string };
        if (cancelled) return;

        socket = new WebSocket(
          `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?surface=web&token=${token}`,
        );
        ws.current = socket;

        socket.onopen = () => setConnected(true);
        socket.onclose = () => setConnected(false);
        socket.onerror = () => setError('lost the connection to the daemon');
        socket.onmessage = (ev) => {
          let msg: ServerMessage;
          try {
            msg = JSON.parse(ev.data as string) as ServerMessage;
          } catch {
            return;
          }
          if (msg.kind === 'hello') {
            setSnapshot(msg.snapshot);
            // Pull history before tailing, so a late-joining tab sees it all.
            void execute({ type: 'query.events', sinceSeq: 0 }).then((r) =>
              setEvents(r.events as StoredEvent<DomainEvent>[]),
            );
          } else if (msg.kind === 'event') {
            setEvents((prev) =>
              prev.some((e) => e.seq === msg.stored.seq) ? prev : [...prev, msg.stored],
            );
            // Any state-affecting event invalidates the derived view.
            void execute({ type: 'query.status' }).then(setSnapshot).catch(() => undefined);
          } else if (msg.kind === 'result') {
            const handler = waiting.current.get(msg.id);
            waiting.current.delete(msg.id);
            handler?.(msg);
          }
        };
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      cancelled = true;
      socket?.close();
    };
  }, [execute]);

  return { connected, error, snapshot, events, execute };
}

export class PiedRequestError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  constructor(err: PiedError) {
    super(err.message);
    this.code = err.code;
    this.hint = err.hint;
  }
}

export function eventsForAgent(
  events: readonly StoredEvent<DomainEvent>[],
  agentId: string,
): StoredEvent<DomainEvent>[] {
  return events.filter((e) => 'agentId' in e.event && e.event.agentId === agentId);
}

export function agentLabel(a: AgentSnapshot): string {
  return a.spec.title || a.spec.instruction.slice(0, 40);
}
