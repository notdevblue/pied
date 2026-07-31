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
  readonly #usedFile: string;
  #cache: LeaseMap | undefined;
  #used: string[] | undefined;

  constructor(dataDir: string) {
    this.#file = join(dataDir, 'leases.json');
    this.#usedFile = join(dataDir, 'slots-used.json');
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

  /**
   * Slots that have carried a task before, tracked separately because a lease is
   * deleted on release and this must outlive it.
   *
   * It answers `Workspace.fresh`: a slot straight out of `pied vcs setup` holds
   * depot content and nothing else, so the project's setup command has to run in
   * it. Once a task has built there, the build output survives `p4 revert`, and
   * re-running setup on every dispatch would burn minutes for nothing.
   */
  wasUsed(slot: string): boolean {
    if (!this.#used) {
      try {
        const parsed = JSON.parse(readFileSync(this.#usedFile, 'utf8')) as unknown;
        this.#used = Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
      } catch {
        this.#used = [];
      }
    }
    return this.#used.includes(slot);
  }

  markUsed(slot: string): void {
    if (this.wasUsed(slot)) return;
    const next = [...(this.#used ?? []), slot];
    mkdirSync(dirname(this.#usedFile), { recursive: true });
    const tmp = `${this.#usedFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.#usedFile);
    this.#used = next;
  }
}
