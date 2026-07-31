import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { DomainEvent, StoredEvent } from '@pied/shared';

// `node:sqlite` is newer than the builtin list some bundlers ship with, and a
// static import gets rewritten to a bare `sqlite` specifier that then fails to
// resolve. Loading it through createRequire keeps the type-level import (erased
// at compile time) while making the runtime load opaque to any transform.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: typeof DatabaseSyncType;
};

/**
 * Append-only event log — the single source of truth.
 *
 * Everything else (agent state, workspace leases, pending questions) is a fold
 * over this table. There are deliberately no mutable projection tables: a row
 * that can be UPDATEd is a row that can disagree with a replay, and the whole
 * "attach a browser hours later and see the full history" guarantee rests on
 * replay and live tail producing the same result.
 *
 * `node:sqlite` is used on purpose — it ships with Node, so installing Pied
 * never needs a native toolchain.
 */

export type Clock = () => Date;

export interface EventLogOptions {
  /** Absolute file path, or ':memory:' for tests. */
  readonly file: string;
  readonly clock?: Clock;
}

export type EventListener = (stored: StoredEvent) => void;

interface EventRow {
  seq: number;
  at: string;
  payload: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,
  type     TEXT NOT NULL,
  agent_id TEXT,
  payload  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_agent ON events(agent_id);
CREATE INDEX IF NOT EXISTS idx_events_type  ON events(type);
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
`;

export class EventLog {
  readonly #db: DatabaseSyncType;
  readonly #clock: Clock;
  readonly #listeners = new Set<EventListener>();

  constructor(options: EventLogOptions) {
    if (options.file !== ':memory:') mkdirSync(dirname(options.file), { recursive: true });
    this.#db = new DatabaseSync(options.file);
    this.#db.exec('PRAGMA journal_mode = WAL;');
    this.#db.exec('PRAGMA foreign_keys = ON;');
    this.#db.exec(SCHEMA);
    this.#clock = options.clock ?? (() => new Date());
  }

  /**
   * Appends and fans out to live subscribers.
   *
   * Listener exceptions are swallowed on purpose: a badly behaved UI socket or
   * extension hook must not be able to roll back a durable write or stop other
   * listeners from seeing the event.
   */
  append(event: DomainEvent): StoredEvent {
    const at = this.#clock().toISOString();
    const agentId = 'agentId' in event ? (event.agentId as string) : null;
    const stmt = this.#db.prepare(
      'INSERT INTO events (at, type, agent_id, payload) VALUES (?, ?, ?, ?) RETURNING seq',
    );
    const row = stmt.get(at, event.type, agentId, JSON.stringify(event)) as
      | { seq: number }
      | undefined;
    if (!row) throw new Error('eventlog: insert returned no row');

    const stored: StoredEvent = { seq: row.seq, at, event };
    for (const listener of this.#listeners) {
      try {
        listener(stored);
      } catch {
        // intentionally ignored — see doc comment
      }
    }
    return stored;
  }

  read(sinceSeq = 0): StoredEvent[] {
    const rows = this.#db
      .prepare('SELECT seq, at, payload FROM events WHERE seq > ? ORDER BY seq ASC')
      .all(sinceSeq) as unknown as EventRow[];
    return rows.map((r) => ({
      seq: r.seq,
      at: r.at,
      event: JSON.parse(r.payload) as DomainEvent,
    }));
  }

  readForAgent(agentId: string): StoredEvent[] {
    const rows = this.#db
      .prepare('SELECT seq, at, payload FROM events WHERE agent_id = ? ORDER BY seq ASC')
      .all(agentId) as unknown as EventRow[];
    return rows.map((r) => ({
      seq: r.seq,
      at: r.at,
      event: JSON.parse(r.payload) as DomainEvent,
    }));
  }

  lastSeq(): number {
    const row = this.#db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events').get() as
      | { s: number }
      | undefined;
    return row?.s ?? 0;
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    this.#listeners.clear();
    this.#db.close();
  }
}
