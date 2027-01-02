// The teams the plugin keeps: one folder per team with team.json (the state) and TEAM.md (what members read).
// Written only by the plugin. All writes are synchronous, so two hooks of one process never interleave a read-modify-write;
// `update` also holds a lock file per team, so another process (a second daemon, the adopt helper) cannot read the same record, change
// it and write it back over this one: it waits its turn and sees the change.
// The teams live in `~/.agent-teams/teams/<id>`. A team that is only in the old state folder is read from there (read-only) and
// written to the new one with its next change; `ateam team migrate` moves the rest of its files.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRetire, readStoredApproval, renderTeamFile } from '../model';
import type { Team } from '../model';
import { legacyTeamsDir, slugify, teamsDir, writeFileAtomic } from '../shared';
import { acquireLock } from '../adopt/lock';
import { renderProject, writeProjectFiles } from './projectFiles';

/** A charter member or start failure written before `agent` was renamed `provider`, and a member before `id` was renamed `label`. */
type OldNames = { agent?: string; provider?: string; id?: string; label?: string };

/**
 * Reads a team written before the renames of docs/glossary.md: a charter member's (and its start failure's) `agent` becomes
 * `provider`, a charter member's `id` becomes `label`, `retire: close` becomes `auto`, and an approval mode's old name becomes its new one
 * (`approve-all` is `autopilot`, `orchestrator-only` is `supervised`, `everywhere` is `manual`). The file on disk is not rewritten until the team is saved.
 */
function upgrade(team: Team): Team {
  const charter = team.charter;
  if (charter) charter.retire = readRetire(charter.retire) ?? 'auto';
  if (charter) charter.approval = readStoredApproval(charter.approval) ?? charter.approval;
  for (const member of charter?.members ?? []) {
    const old = member as OldNames;
    if (old.id !== undefined) {
      if (old.label === undefined) old.label = old.id;
      delete old.id;
    }
    for (const record of [member, member.startFailure] as (OldNames | undefined)[]) {
      if (!record || record.agent === undefined) continue;
      if (record.provider === undefined) record.provider = record.agent;
      delete record.agent;
    }
    if (member.retire !== undefined) { const retire = readRetire(member.retire); if (retire) member.retire = retire; else delete member.retire; }
  }
  return team;
}

/** A team's lock is dead after this long whatever its pid says: a read-modify-write takes milliseconds. */
const UPDATE_LOCK_MAX_AGE_MS = 30_000;
const UPDATE_LOCK_WAIT_MS = 5_000;
const UPDATE_LOCK_FILE = 'update.lock';

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Another process (or a stuck one) holds the team's record: the change was not made, and may be tried again. */
export class TeamBusyError extends Error {
  constructor(id: string) {
    super(`Team ${id} is being changed by something else right now; nothing was changed. Try again.`);
  }
}

interface StoreOptions {
  /** How long `update` waits for another writer of the same team before it gives up. */
  lockWaitMs?: number;
  /** Waits that long, blocking (the store is synchronous). */
  sleep?: (ms: number) => void;
}

export class TeamStore {
  /** `legacyDir`: where teams were kept before; read-only, and only a team missing from `dir` is read from it. Absent: no fallback. */
  constructor(
    private readonly dir: string = teamsDir(),
    private readonly legacyDir: string | undefined = dir === teamsDir() ? legacyTeamsDir() : undefined,
    private readonly options: StoreOptions = {},
  ) {}

  /** The teams this instance is inside an `update` of, with the team the update is changing. */
  private readonly transactions = new Map<string, Team>();

  /** The team id for a team name. A team id (a UUID, or an old slug) is its own key, so a name and an id both find the team. */
  idOf(nameOrId: string): string {
    return slugify(nameOrId);
  }

  folder(id: string): string {
    return join(this.dir, id);
  }

  /** Where the team was kept before state moved, when it is still there and not yet in the new folder. */
  legacyFolder(id: string): string | undefined {
    if (!this.legacyDir || existsSync(join(this.folder(id), 'team.json'))) return undefined;
    const folder = join(this.legacyDir, id);
    return existsSync(join(folder, 'team.json')) ? folder : undefined;
  }

  teamFilePath(id: string): string {
    return join(this.folder(id), 'TEAM.md');
  }

  /** PROJECT.md: the project's context, goals and outcomes, beside TEAM.md. */
  projectFilePath(id: string): string {
    return join(this.folder(id), 'PROJECT.md');
  }

  /** The folder of PROJECT.md and the files beside it (goals/G<n>.md, project/memory.md). */
  projectFolder(id: string): string {
    return this.folder(id);
  }

  private read(dir: string, id: string): Team | undefined {
    try {
      return upgrade(JSON.parse(readFileSync(join(dir, id, 'team.json'), 'utf8')) as Team);
    } catch {
      return undefined;
    }
  }

  get(id: string): Team | undefined {
    return this.read(this.dir, id) ?? (this.legacyDir ? this.read(this.legacyDir, id) : undefined);
  }

  list(): Team[] {
    const ids = new Set<string>();
    for (const dir of [this.dir, this.legacyDir]) {
      if (dir && existsSync(dir)) for (const id of readdirSync(dir)) ids.add(id);
    }
    return [...ids].flatMap(id => this.get(id) ?? []);
  }

  /** The team whose orchestrator is this Paseo agent: found from what the plugin recorded, never from the agent's own metadata. */
  findByOrchestrator(agentId: string): Team | undefined {
    return this.list().find(team => team.orchestrator?.agentId === agentId);
  }

  /**
   * A member started before teams were keyed by id carries the team's name in its metadata, not the id the team is stored under.
   * It is found only on a not ended team of exactly that name that lists this agent under this label (and, when `server` is given,
   * on that server); two or more such teams are ambiguous and nobody is found.
   */
  findByLegacyName(name: string, agentId: string, label: string, server?: string): Team | undefined {
    const hits = this.list().filter(team => !team.endedAt && team.name === name
      && team.members.some(m => m.agentId === agentId && m.label === label && (server === undefined || m.serverId === server)));
    return hits.length === 1 ? hits[0] : undefined;
  }

  /**
   * Writes the whole record, under the team's lock: a rollback to a copy taken before, or a first record. A change to a team that
   * exists is made with `update` (or `upsert`), which reads the current record under the lock; a `save` of an object read earlier
   * replaces whatever was written since, so it is for those two cases only. Inside an `update` of the same team the only object
   * it takes is the one `update` is changing (it is written when the change ends).
   */
  save(team: Team): void {
    const inside = this.transactions.get(team.id);
    if (inside) {
      if (inside === team) return;
      throw new Error(`Team ${team.id} is being updated: change the team the update was given, do not save another copy of it.`);
    }
    this.under(team.id, () => this.write(team));
  }

  /** Changes a team in place and saves it; does nothing for an unknown team. */
  update(id: string, change: (team: Team) => void): Team | undefined {
    const inside = this.transactions.get(id);
    // An update inside an update changes the outer one's team, so what the inner change did is written with it, not lost.
    if (inside) {
      change(inside);
      return inside;
    }
    if (!this.get(id)) return undefined;
    return this.under(id, () => {
      const team = this.get(id);
      if (!team) return undefined;
      this.transactions.set(id, team);
      try {
        change(team);
      } finally {
        this.transactions.delete(id);
      }
      this.write(team);
      return team;
    });
  }

  /** The record `build` makes from the current one (undefined when there is none yet), written under the lock: a team that may be new. */
  upsert(id: string, build: (current: Team | undefined) => Team): Team {
    if (this.transactions.has(id)) throw new Error(`Team ${id} is being updated: use the update's own team.`);
    return this.under(id, () => {
      const team = build(this.get(id));
      if (team.id !== id) throw new Error(`upsert of ${id} built the team ${team.id}.`);
      this.write(team);
      return team;
    });
  }

  /** `run` (which may wait on other things) with the team's lock held: no other process can change team.json meanwhile. Keep it short: the lock is dead after 30 s. */
  async exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    mkdirSync(this.folder(id), { recursive: true });
    const lock = this.lock(id);
    try {
      return await run();
    } finally {
      lock.release();
    }
  }

  private write(team: Team): void {
    mkdirSync(this.folder(team.id), { recursive: true });
    writeFileAtomic(join(this.folder(team.id), 'team.json'), JSON.stringify(team, null, 2) + '\n');
    writeFileAtomic(this.teamFilePath(team.id), renderTeamFile(team, this.teamFilePath(team.id)));
    writeFileAtomic(this.projectFilePath(team.id), renderProject(team));
    writeProjectFiles(this.folder(team.id), team);
  }

  /** `run` with the team's lock held (the folder is made for it, so a team that is new can be locked too). */
  private under<T>(id: string, run: () => T): T {
    mkdirSync(this.folder(id), { recursive: true });
    const lock = this.lock(id);
    try {
      return run();
    } finally {
      lock.release();
    }
  }

  private lock(id: string): { release(): void } {
    const wait = this.options.lockWaitMs ?? UPDATE_LOCK_WAIT_MS;
    const sleep = this.options.sleep ?? sleepSync;
    for (let waited = 0; ; waited += 20) {
      const lock = acquireLock(this.folder(id), Date.now, { file: UPDATE_LOCK_FILE, maxAgeMs: UPDATE_LOCK_MAX_AGE_MS });
      if (lock) return lock;
      if (waited >= wait) throw new TeamBusyError(id);
      sleep(20);
    }
  }
}
