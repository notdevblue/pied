import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonClient } from '@pied/cli/client';
import type {
  Command,
  CommandResults,
  DomainEvent,
  StatusSnapshot,
  StoredEvent,
} from '@pied/shared';

/**
 * The terminal is an observer, exactly like the browser.
 *
 * Same contract as `web/src/daemon.ts`: pull the whole log on attach, then
 * tail. One difference — the web re-runs `query.status` on every single event,
 * which a browser absorbs and a redraw-per-keystroke terminal does not, so the
 * refresh is coalesced.
 */

const STATUS_DEBOUNCE_MS = 80;

/** What the UI draws before the first answer arrives. Empty, never absent. */
const EMPTY: StatusSnapshot = { agents: [], plans: [], approvals: [], capacity: null };

export interface DaemonView {
  readonly connected: boolean;
  readonly snapshot: StatusSnapshot;
  readonly events: readonly StoredEvent<DomainEvent>[];
  readonly execute: <C extends Command>(command: C) => Promise<CommandResults[C['type']]>;
}

export function useDaemon(client: DaemonClient): DaemonView {
  const [connected, setConnected] = useState(true);
  const [snapshot, setSnapshot] = useState<StatusSnapshot>(EMPTY);
  const [events, setEvents] = useState<StoredEvent<DomainEvent>[]>([]);
  const pendingRefresh = useRef<NodeJS.Timeout | undefined>(undefined);

  const execute = useCallback(
    <C extends Command>(command: C): Promise<CommandResults[C['type']]> => client.execute(command),
    [client],
  );

  useEffect(() => {
    let live = true;
    const refresh = (): void => {
      if (pendingRefresh.current) return;
      pendingRefresh.current = setTimeout(() => {
        pendingRefresh.current = undefined;
        void client
          .execute({ type: 'query.status' })
          .then((s) => {
            if (live) setSnapshot(s);
          })
          .catch(() => undefined);
      }, STATUS_DEBOUNCE_MS);
    };

    client.onClose(() => {
      if (live) setConnected(false);
    });
    client.onMessage((m) => {
      if (!live) return;
      if (m.kind === 'event') {
        setEvents((prev) =>
          prev.some((e) => e.seq === m.stored.seq) ? prev : [...prev, m.stored],
        );
        refresh();
      }
    });

    // Both carry a `.catch`, like `refresh` above does. A request the daemon never
    // answers now settles as a failure instead of hanging — `DaemonClient` closes
    // out whatever is waiting when the socket goes, which is what keeps `pied stop`
    // from hanging on its own reply — so an unhandled rejection here would take the
    // terminal down at the moment it should be drawing "the daemon went away".
    void client
      .execute({ type: 'query.status' })
      .then((s) => {
        if (live) setSnapshot(s);
      })
      .catch(() => undefined);
    void client
      .execute({ type: 'query.events', sinceSeq: 0 })
      .then((r) => {
        if (live) setEvents(r.events as StoredEvent<DomainEvent>[]);
      })
      .catch(() => undefined);

    return () => {
      live = false;
      if (pendingRefresh.current) clearTimeout(pendingRefresh.current);
    };
  }, [client]);

  return { connected, snapshot, events, execute };
}
