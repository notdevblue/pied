import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Which pool slot is lent to which task, on disk.
 *
 * The event log already records `workspace.acquired` / `workspace.released`, but
 * the provider needs its own copy for two reasons: `capacity()` has to answer
 * before the engine has replayed anything, and a lease must survive a daemon
 * restart so a crash cannot hand slot 2 to a second agent while the first
 * agent's unsubmitted work is still sitting in it.
 */

export interface Lease {
  readonly taskId: string;
  readonly changelist: string;
  readonly acquiredAt: string;
}

export type LeaseMap = Record<string, Lease>;

export class LeaseStore {
  readonly #file: string;
  #cache: LeaseMap | undefined;

  constructor(dataDir: string) {
    this.#file = join(dataDir, 'leases.json');
  }

  read(): LeaseMap {
    if (this.#cache) return this.#cache;
    try {
      const parsed = JSON.parse(readFileSync(this.#file, 'utf8')) as unknown;
      this.#cache =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as LeaseMap)
          : {};
    } catch {
      this.#cache = {};
    }
    return this.#cache;
  }

  /**
   * Write through a temporary file and rename.
   *
   * A torn lease file after a crash would be worse than a stale one: the pool
   * would either double-lend a slot or forget work that is still in it.
   */
  write(next: LeaseMap): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.#file);
    this.#cache = next;
  }

  claim(slot: string, lease: Lease): void {
    this.write({ ...this.read(), [slot]: lease });
  }

  release(slot: string): void {
    const next = { ...this.read() };
    delete next[slot];
    this.write(next);
  }

  slotFor(taskId: string): string | undefined {
    return Object.entries(this.read()).find(([, l]) => l.taskId === taskId)?.[0];
  }
}
