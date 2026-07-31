import { useCallback, useEffect, useRef, useState } from 'react';
import { DaemonClient } from '@pied/cli/client';
import type { ProjectEntry } from '@pied/core';
import type {
  Command,
  CommandResults,
  DomainEvent,
  StatusSnapshot,
  StoredEvent,
} from '@pied/shared';

/**
 * One TUI, several daemons.
 *
 * A daemon still serves exactly one project — that does not change here. What
 * changes is that this surface holds a client per project instead of one, so
 * each project keeps its own event log, its own replay, and its own port. The
 * cross-project view is assembled in the terminal and nowhere else; the core
 * never learns that more than one project exists.
 *
 * Only the project you launched in is started. The rest are connected to if
 * they are already answering and left alone if they are not: opening a console
 * is not a reason to spawn eight detached node processes.
 */

const STATUS_DEBOUNCE_MS = 80;

const EMPTY: StatusSnapshot = { agents: [], plans: [], approvals: [], capacity: null };

/**
 * The message and the advice, not just the message.
 *
 * `CliError` carries a `hint` for exactly the failures that read as nonsense
 * without one — "Unexpected server response: 401" means a daemon is running
 * there under a different token, which nobody deduces from the number.
 */
function explain(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const hint = (err as { hint?: string }).hint;
  return hint === undefined ? err.message : `${err.message} — ${hint}`;
}

export type ProjectStatus = 'offline' | 'connecting' | 'connected' | 'failed';

export interface ProjectView {
  readonly entry: ProjectEntry;
  readonly status: ProjectStatus;
  /** ISO time the daemon booted, once it has answered /health. */
  readonly startedAt: string | undefined;
  readonly detail: string | undefined;
  readonly snapshot: StatusSnapshot;
  readonly events: readonly StoredEvent<DomainEvent>[];
  readonly collapsed: boolean;
}

interface Slot {
  entry: ProjectEntry;
  status: ProjectStatus;
  startedAt: string | undefined;
  detail: string | undefined;
  snapshot: StatusSnapshot;
  events: StoredEvent<DomainEvent>[];
  collapsed: boolean;
  client: DaemonClient | undefined;
  refreshTimer: NodeJS.Timeout | undefined;
}

export interface Fleet {
  readonly projects: readonly ProjectView[];
  /** Start (or re-attach to) one project's daemon. */
  readonly connect: (dir: string, autoStart: boolean) => void;
  readonly toggleCollapse: (dir: string) => void;
  readonly execute: <C extends Command>(
    dir: string,
    command: C,
  ) => Promise<CommandResults[C['type']]>;
}

/**
 * How a client is made. Injected so the fleet can be exercised without a daemon
 * per project — connecting to N real ports is the one thing these tests cannot
 * do, and it is also the thing most worth testing.
 */
export type ClientFactory = (entry: ProjectEntry, autoStart: boolean) => DaemonClient;

const realClient: ClientFactory = (entry, autoStart) =>
  new DaemonClient({ port: entry.port, projectDir: entry.dir, autoStart });

export function useFleet(
  entries: readonly ProjectEntry[],
  startDir: string,
  createClient: ClientFactory = realClient,
): Fleet {
  const slots = useRef(new Map<string, Slot>());
  const [, bump] = useState(0);
  const render = useCallback(() => bump((n) => n + 1), []);

  // Seed one slot per registered project, preserving anything already live.
  for (const entry of entries) {
    if (slots.current.has(entry.dir)) continue;
    slots.current.set(entry.dir, {
      entry,
      status: 'offline',
      startedAt: undefined,
      detail: undefined,
      snapshot: EMPTY,
      events: [],
      collapsed: false,
      client: undefined,
      refreshTimer: undefined,
    });
  }

  /**
   * Sockets belonging to projects that are no longer registered.
   *
   * The map only ever grew, which was fine while the registry only ever grew.
   * Removing one left its slot — and therefore its row — on screen until the
   * next launch, because closing a client is a side effect and cannot happen
   * while rendering. The list below is built from `entries`, so the row goes
   * immediately and this only has to catch up with the socket.
   */
  useEffect(() => {
    for (const [dir, slot] of slots.current) {
      if (entries.some((e) => e.dir === dir)) continue;
      if (slot.refreshTimer) clearTimeout(slot.refreshTimer);
      slot.client?.close();
      slots.current.delete(dir);
    }
  }, [entries]);

  const attach = useCallback(
    (dir: string, autoStart: boolean) => {
      const slot = slots.current.get(dir);
      if (!slot || slot.status === 'connecting' || slot.status === 'connected') return;
      slot.status = 'connecting';
      slot.detail = autoStart ? 'starting the daemon…' : undefined;
      render();

      const client = createClient(slot.entry, autoStart);
      slot.client = client;

      const refresh = (): void => {
        if (slot.refreshTimer) return;
        slot.refreshTimer = setTimeout(() => {
          slot.refreshTimer = undefined;
          void client
            .execute({ type: 'query.status' })
            .then((s) => {
              slot.snapshot = s;
              render();
            })
            .catch(() => undefined);
        }, STATUS_DEBOUNCE_MS);
      };

      void client
        .connect()
        .then(async () => {
          slot.status = 'connected';
          slot.detail = undefined;
          client.onClose(() => {
            slot.status = 'offline';
            slot.detail = 'the daemon went away';
            slot.client = undefined;
            render();
          });
          client.onMessage((m) => {
            if (m.kind !== 'event') return;
            if (!slot.events.some((e) => e.seq === m.stored.seq)) slot.events.push(m.stored);
            refresh();
            render();
          });
          const [status, history] = await Promise.all([
            client.execute({ type: 'query.status' }),
            client.execute({ type: 'query.events', sinceSeq: 0 }),
          ]);
          slot.snapshot = status;
          slot.events = history.events as StoredEvent<DomainEvent>[];
          render();
          // Best effort and after the fact: it decides whether to show a
          // notice, so it must not delay anything anyone is waiting for.
          void fetch(`http://127.0.0.1:${slot.entry.port}/health`, {
            signal: AbortSignal.timeout(1000),
          })
            .then((r) => r.json() as Promise<{ startedAt?: string }>)
            .then((h) => {
              slot.startedAt = h.startedAt;
              render();
            })
            .catch(() => undefined);
        })
        .catch((err: unknown) => {
          // Not an error worth shouting about for a project nobody asked to
          // start — it just means that daemon is not running.
          slot.status = autoStart ? 'failed' : 'offline';
          slot.detail = explain(err);
          slot.client = undefined;
          render();
        });
    },
    [render, createClient],
  );

  useEffect(() => {
    // The project you launched in is the one you asked for, so it gets started.
    // Everything else is probed and left alone.
    for (const [dir] of slots.current) attach(dir, dir === startDir);
    return () => {
      for (const slot of slots.current.values()) {
        if (slot.refreshTimer) clearTimeout(slot.refreshTimer);
        slot.client?.close();
      }
    };
    // Deliberately once: re-running this would reconnect every project on any
    // registry change, and the registry is re-read on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const execute = useCallback(
    <C extends Command>(dir: string, command: C): Promise<CommandResults[C['type']]> => {
      const client = slots.current.get(dir)?.client;
      if (!client) return Promise.reject(new Error(`${dir} is not connected`));
      return client.execute(command);
    },
    [],
  );

  const toggleCollapse = useCallback(
    (dir: string) => {
      const slot = slots.current.get(dir);
      if (!slot) return;
      slot.collapsed = !slot.collapsed;
      render();
    },
    [render],
  );

  // Driven by `entries`, not by the slot map: the registry decides which
  // projects exist and a slot only carries what is known about a live one.
  const projects: ProjectView[] = entries.map((entry) => {
    const s = slots.current.get(entry.dir);
    return {
      entry,
      status: s?.status ?? 'offline',
      startedAt: s?.startedAt,
      detail: s?.detail,
      snapshot: s?.snapshot ?? EMPTY,
      events: s?.events ?? [],
      collapsed: s?.collapsed ?? false,
    };
  });

  return { projects, connect: attach, toggleCollapse, execute };
}
