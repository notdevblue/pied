import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DEFAULT_PORT } from '@pied/shared';
import { projectsFile } from './paths.js';

/**
 * Which projects exist, and which port each one's daemon answers on.
 *
 * A daemon serves exactly one project, and that stays true — this file is the
 * missing half of it. The port was global and defaulted to 4517 for everyone,
 * so a second project could only be reached by hand-editing its config, and a
 * surface that wants to watch several at once had nowhere to look them up.
 *
 * It is a registry, not a source of truth about what is running: an entry is a
 * reservation. Whether the daemon is up is answered by asking it, and by
 * nothing else — a pid or a live flag in here would be a cache that disagrees
 * with reality the first time a process is killed.
 */

export interface ProjectEntry {
  readonly dir: string;
  readonly name: string;
  readonly port: number;
  /** ISO timestamp of the last daemon start. Ordering only. */
  readonly lastSeen: string;
}

interface RegistryFile {
  readonly version: 1;
  readonly projects: readonly ProjectEntry[];
}

function read(): ProjectEntry[] {
  try {
    const raw = JSON.parse(readFileSync(projectsFile(), 'utf8')) as Partial<RegistryFile>;
    if (!Array.isArray(raw.projects)) return [];
    return dedupePorts(
      raw.projects.filter(
        (p): p is ProjectEntry =>
          typeof p?.dir === 'string' && typeof p.port === 'number' && Number.isInteger(p.port),
      ),
    );
  } catch {
    // Absent or unreadable. An empty registry is a working registry.
    return [];
  }
}

/**
 * One port, one project.
 *
 * A daemon records the port it actually bound, which may be a number another
 * project had reserved — so the file can end up with two rows claiming one
 * port, and then the loser's next command reaches the wrong daemon and gets
 * `daemon.otherProject`. Repaired on read rather than by a migration: the fix
 * has to apply to files that already went wrong, and the next write persists it.
 */
function dedupePorts(projects: readonly ProjectEntry[]): ProjectEntry[] {
  const settled: ProjectEntry[] = [];
  // Most recently seen first, so the one that actually bound keeps the number.
  for (const p of [...projects].sort((a, b) => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? ''))) {
    settled.push(portTaken(settled, p.port, p.dir) ? { ...p, port: nextFreePort(settled, p.dir) } : p);
  }
  // Back to the file's own order, so a read does not silently reshuffle it.
  return projects.map((p) => settled.find((s) => s.dir === p.dir) ?? p);
}

function write(projects: readonly ProjectEntry[]): void {
  const path = projectsFile();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const body: RegistryFile = { version: 1, projects };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
  // Rename so a reader never sees half a file. Two daemons starting at once
  // can still lose one entry to the other; the loser re-registers next start,
  // which is cheaper than a lock file nobody cleans up after a crash.
  renameSync(tmp, path);
}

/** Newest first, so a surface's default order is "what you were just doing". */
export function listProjects(): ProjectEntry[] {
  return read().sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

export function findProject(projectDir: string): ProjectEntry | undefined {
  const dir = resolve(projectDir);
  return read().find((p) => resolve(p.dir) === dir);
}

function portTaken(projects: readonly ProjectEntry[], port: number, exceptDir: string): boolean {
  return projects.some((p) => p.port === port && resolve(p.dir) !== resolve(exceptDir));
}

/**
 * The port this project's daemon uses, reserving one the first time.
 *
 * `explicit` — `--port`, or a `port` set in the project's own config — always
 * wins and is recorded, because the user naming a port is the end of the
 * discussion. Otherwise the first project keeps 4517 and later ones take the
 * next free number, so nothing about a single-project machine changes.
 */
export function resolvePort(projectDir: string, explicit?: number): number {
  const dir = resolve(projectDir);
  const projects = read();
  const existing = projects.find((p) => resolve(p.dir) === dir);

  if (explicit !== undefined) {
    if (existing?.port !== explicit) registerProject(dir, explicit);
    return explicit;
  }
  if (existing) return existing.port;

  let port = DEFAULT_PORT;
  while (portTaken(projects, port, dir)) port += 1;
  registerProject(dir, port);
  return port;
}

/**
 * Record where a project answers, and take that port off anyone else.
 *
 * A daemon registers the port it actually bound, which is not always the one
 * it reserved — something else may hold it, so `#listen` steps forward. If the
 * number it lands on was another project's reservation, leaving both rows in
 * place sends that project's next command to the wrong daemon and it gets
 * `daemon.otherProject` for its trouble. A port belongs to one project;
 * whoever is actually listening on it is the one holding it.
 */
export function registerProject(projectDir: string, port: number): ProjectEntry {
  const dir = resolve(projectDir);
  const entry: ProjectEntry = {
    dir,
    name: basename(dir),
    port,
    lastSeen: new Date().toISOString(),
  };
  // Built up as we go, so two projects evicted in the same pass cannot both be
  // handed the same replacement.
  const settled: ProjectEntry[] = [entry];
  for (const other of read()) {
    if (resolve(other.dir) === dir) continue;
    settled.push(
      other.port === port
        ? // The loser keeps its row and loses only its claim; a fresh number is
          // better than dropping a project because someone took its port.
          { ...other, port: nextFreePort(settled, other.dir) }
        : other,
    );
  }
  write(settled);
  return entry;
}

function nextFreePort(taken: readonly ProjectEntry[], forDir: string): number {
  let port = DEFAULT_PORT;
  while (portTaken(taken, port, forDir)) port += 1;
  return port;
}

export function forgetProject(projectDir: string): void {
  const dir = resolve(projectDir);
  write(read().filter((p) => resolve(p.dir) !== dir));
}
