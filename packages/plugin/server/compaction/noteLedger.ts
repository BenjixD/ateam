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
  constructor(private readonly deps: NoteLedgerDeps) {}

  private read(teamId: string): File {
    const path = join(this.deps.folder(teamId), FILE);
    try { if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as File; } catch { /* a damaged ledger is an empty one */ }
    return {};
  }

  private write(teamId: string, file: File): void {
    try { writeFileAtomic(join(this.deps.folder(teamId), FILE), `${JSON.stringify(file)}\n`); } catch (error) { (this.deps.log ?? (() => {}))(`resume note: could not write the ledger (${(error as Error).message})`); }
  }

  /** Written down before the note is put, so that a write that hangs or fails half way is still cleaned up. */
  record(teamId: string, agentId: string, label: string, session: string): void {
    const file = this.read(teamId);
    file[agentId] = { label, session };
    this.write(teamId, file);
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

  private async clearWhere(teamId: string, pick: (agentId: string, entry: Entry) => boolean): Promise<boolean> {
    const file = this.read(teamId);
    let ok = true;
    let changed = false;
    for (const [agentId, entry] of Object.entries(file)) {
      if (!pick(agentId, entry)) continue;
      try {
        await this.deps.remove(entry.session, RESUME_NOTE_KEY);
        delete file[agentId];
        changed = true;
      } catch (error) {
        ok = false;
        (this.deps.log ?? (() => {}))(`resume note: ${entry.label}: could not be removed from its session (${(error as Error).message}); it is tried again`);
      }
    }
    if (changed) this.write(teamId, file);
    return ok;
  }

  has(teamId: string, agentId: string): boolean {
    return agentId in this.read(teamId);
  }
}
