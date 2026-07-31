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
    return raw.projects.filter(
      (p): p is ProjectEntry =>
        typeof p?.dir === 'string' && typeof p.port === 'number' && Number.isInteger(p.port),
    );
  } catch {
    // Absent or unreadable. An empty registry is a working registry.
    return [];
  }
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

export function registerProject(projectDir: string, port: number): ProjectEntry {
  const dir = resolve(projectDir);
  const entry: ProjectEntry = {
    dir,
    name: basename(dir),
    port,
    lastSeen: new Date().toISOString(),
  };
  write([entry, ...read().filter((p) => resolve(p.dir) !== dir)]);
  return entry;
}

export function forgetProject(projectDir: string): void {
  const dir = resolve(projectDir);
  write(read().filter((p) => resolve(p.dir) !== dir));
}
