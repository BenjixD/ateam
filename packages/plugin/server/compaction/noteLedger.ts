// The resume notes the plugin has put into opencode sessions, written down (`resume-notes.json` in the team's folder) so that each one can be taken
// out again: when the session's next turn has ended (the note has been read), when the compaction it was for did not go ahead, when its member is
// retired and when its team ends. Each note has a key of its own (`team-resume-<random>`): the ledger removes only the entry it wrote, never a note a later
// note of the same session (another team's, after the session was re-homed) put, and nothing else of the session or of the user's
// opencode configuration. A removal that fails stays in the ledger and is tried at the next chance, and is logged.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';
import type { RemoveInstruction } from './opencodeSession';
import { newNoteKey } from './resumeNote';

export interface NoteLedgerDeps {
  folder: (teamId: string) => string;
  remove: RemoveInstruction;
  log?: (message: string) => void;
}

/** One note put in a session, by the key it was put under: every note has a key of its own, so a removal can only ever reach the note it was written for. */
interface Entry { agent: string; label: string; session: string; /** Its removal was tried and failed: it is retried whoever the agent is now. */ failed?: true }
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

  /**
   * Written down before the note is put, under a key of its own (returned), so that a write that hangs or fails half way is still cleaned up, and so that
   * nothing that happens to an older note, in this team or in another that used the session before, can remove this one. Undefined when it could not be
   * written: then no note may be put (it could never be taken out).
   */
  record(teamId: string, agentId: string, label: string, session: string): string | undefined {
    const file = this.read(teamId);
    const key = newNoteKey();
    file[key] = { agent: agentId, label, session };
    return this.write(teamId, file) ? key : undefined;
  }

  /** The notes of this agent are removed; false when a removal failed (it stays recorded, marked for retry). */
  async clearAgent(teamId: string, agentId: string): Promise<boolean> {
    return this.clearWhere(teamId, entry => entry.agent === agentId);
  }

  async clearMember(teamId: string, label: string): Promise<boolean> {
    return this.clearWhere(teamId, entry => entry.label === label);
  }

  async clearTeam(teamId: string): Promise<boolean> {
    return this.clearWhere(teamId, () => true);
  }

  /**
   * The retry for a removal that failed: every note of this team whose removal failed before (its agent may still be on the team), and every one whose
   * agent is not among `active` (the orchestrator's stays until the team ends). A note not yet read by its agent's next turn is left alone.
   */
  async clearInactive(teamId: string, active: Set<string>): Promise<boolean> {
    return this.clearWhere(teamId, entry => entry.failed === true || (entry.label !== 'orchestrator' && !active.has(entry.agent)));
  }

  private async clearWhere(teamId: string, pick: (entry: Entry) => boolean): Promise<boolean> {
    let ok = true;
    for (const [key, entry] of Object.entries(this.read(teamId))) {
      if (!pick(entry)) continue;
      try {
        await this.serial(entry.session, () => this.deps.remove(entry.session, key));
        // The file is read again: while the removal was pending another note may have been recorded, and writing back the snapshot from before would
        // erase it. Only this very note is dropped, from what is there now; read and write follow with no await between.
        const current = this.read(teamId);
        if (key in current) {
          delete current[key];
          if (!this.write(teamId, current)) ok = false;
        }
      } catch (error) {
        ok = false;
        const current = this.read(teamId);
        if (current[key] && !current[key].failed) { current[key].failed = true; this.write(teamId, current); }
        (this.deps.log ?? (() => {}))(`resume note: ${entry.label}: could not be removed from its session (${(error as Error).message}); it is tried again`);
      }
    }
    return ok;
  }

  /**
   * The retry that does not wait for a turn: every team's ledger is looked at (at the start of the plugin and on a timer). The notes of an ended team
   * are all taken out; those of a live team, the ones whose removal failed and the ones whose agent is not on its roster any more.
   */
  async sweep(teams: Array<{ id: string; endedAt?: string; members: Array<{ agentId: string }> }>): Promise<void> {
    for (const team of teams) {
      if (!Object.keys(this.read(team.id)).length) continue;
      await (team.endedAt ? this.clearTeam(team.id) : this.clearInactive(team.id, new Set(team.members.map(m => m.agentId)))).catch(() => false);
    }
  }

  has(teamId: string, agentId: string): boolean {
    return Object.values(this.read(teamId)).some(entry => entry.agent === agentId);
  }
}
