// The resume notes the plugin has put into opencode sessions, written down (`resume-notes.json` in the team's folder) so that each one can be taken
// out again: when the session's next turn has ended (the note has been read), when the compaction it was for did not go ahead, when its member is
// retired and when its team ends. The ledger removes only the one entry it wrote (`RESUME_NOTE_KEY`), nothing else of the session or of the user's
// opencode configuration. A removal that fails stays in the ledger and is tried at the next chance, and is logged.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';
import type { RemoveInstruction } from './opencodeSession';
import { RESUME_NOTE_KEY } from './resumeNote';

export interface NoteLedgerDeps {
  folder: (teamId: string) => string;
  remove: RemoveInstruction;
  log?: (message: string) => void;
}

interface Entry { label: string; session: string }
type File = Record<string, Entry>;
const FILE = 'resume-notes.json';

export class NoteLedger {
  /** The last operation (a put or a removal) queued on each session's note: the next one waits for it. */
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly deps: NoteLedgerDeps) {}

  private read(teamId: string): File {
    const path = join(this.deps.folder(teamId), FILE);
    try { if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as File; } catch { /* a damaged ledger is an empty one */ }
    return {};
  }

  private write(teamId: string, file: File): boolean {
    try { writeFileAtomic(join(this.deps.folder(teamId), FILE), `${JSON.stringify(file)}\n`); return true; } catch (error) { (this.deps.log ?? (() => {}))(`resume note: could not write the ledger (${(error as Error).message})`); return false; }
  }

  /**
   * Runs `fn` (the put of a note, or the removal of one) after every earlier operation on that session's note has ended, so that a removal never
   * overtakes a put that is still on its way (it would find nothing, be counted as done, and the put would then land with no record to remove it).
   */
  serial<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.tails.get(session) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => {}, () => {});
    this.tails.set(session, tail);
    void tail.then(() => { if (this.tails.get(session) === tail) this.tails.delete(session); });
    return run;
  }

  /** Written down before the note is put, so that a write that hangs or fails half way is still cleaned up. False when it could not be written: then no note may be put (it could never be taken out). */
  record(teamId: string, agentId: string, label: string, session: string): boolean {
    const file = this.read(teamId);
    file[agentId] = { label, session };
    return this.write(teamId, file);
  }

  /** The note of this agent is removed if there is one; false when a removal failed (it stays recorded). */
  async clearAgent(teamId: string, agentId: string): Promise<boolean> {
    return this.clearWhere(teamId, id => id === agentId);
  }

  async clearMember(teamId: string, label: string): Promise<boolean> {
    return this.clearWhere(teamId, (_, entry) => entry.label === label);
  }

  async clearTeam(teamId: string): Promise<boolean> {
    return this.clearWhere(teamId, () => true);
  }

  /** The retry for a removal that failed once its member is gone: every note of this team whose agent is not among `active` (the orchestrator's stays until the team ends). */
  async clearInactive(teamId: string, active: Set<string>): Promise<boolean> {
    return this.clearWhere(teamId, (agentId, entry) => entry.label !== 'orchestrator' && !active.has(agentId));
  }

  private async clearWhere(teamId: string, pick: (agentId: string, entry: Entry) => boolean): Promise<boolean> {
    const file = this.read(teamId);
    let ok = true;
    for (const [agentId, entry] of Object.entries(file)) {
      if (!pick(agentId, entry)) continue;
      try {
        await this.serial(entry.session, () => this.deps.remove(entry.session, RESUME_NOTE_KEY));
        // The file is read again: while the removal was pending another agent may have recorded a note, or this one a newer note, and writing back the
        // snapshot from before would erase it. Only this very entry is dropped, from what is there now; read and write follow with no await between.
        const current = this.read(teamId);
        if (current[agentId]?.session === entry.session && current[agentId]?.label === entry.label) {
          delete current[agentId];
          if (!this.write(teamId, current)) ok = false;
        }
      } catch (error) {
        ok = false;
        (this.deps.log ?? (() => {}))(`resume note: ${entry.label}: could not be removed from its session (${(error as Error).message}); it is tried again`);
      }
    }
    return ok;
  }

  /**
   * The retry that does not wait for a turn: every team's ledger is looked at (at the start of the plugin and on a timer). The notes of an ended team
   * are all taken out; those of a live team, only the ones whose agent is not on its roster any more. A removal that fails stays for the next sweep.
   */
  async sweep(teams: Array<{ id: string; endedAt?: string; members: Array<{ agentId: string }> }>): Promise<void> {
    for (const team of teams) {
      if (!Object.keys(this.read(team.id)).length) continue;
      await (team.endedAt ? this.clearTeam(team.id) : this.clearInactive(team.id, new Set(team.members.map(m => m.agentId)))).catch(() => false);
    }
  }

  has(teamId: string, agentId: string): boolean {
    return agentId in this.read(teamId);
  }
}
