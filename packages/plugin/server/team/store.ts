// The teams the plugin keeps: one folder per team with team.json (the state) and TEAM.md (what members read).
// Written only by the plugin (design 6.1); all writes are synchronous, so two hooks never interleave a read-modify-write.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderTeamFile } from '../projects';
import type { Team } from '../projects';
import { slugify, stateDir, writeFileAtomic } from '../shared';

export class TeamStore {
  constructor(private readonly dir: string = join(stateDir(), 'teams')) {}

  /** The team id for a project name. */
  idOf(project: string): string {
    return slugify(project);
  }

  folder(id: string): string {
    return join(this.dir, id);
  }

  teamFilePath(id: string): string {
    return join(this.folder(id), 'TEAM.md');
  }

  get(id: string): Team | undefined {
    try {
      return JSON.parse(readFileSync(join(this.folder(id), 'team.json'), 'utf8')) as Team;
    } catch {
      return undefined;
    }
  }

  list(): Team[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).flatMap(id => this.get(id) ?? []);
  }

  save(team: Team): void {
    mkdirSync(this.folder(team.id), { recursive: true });
    writeFileAtomic(join(this.folder(team.id), 'team.json'), JSON.stringify(team, null, 2) + '\n');
    writeFileAtomic(this.teamFilePath(team.id), renderTeamFile(team, this.teamFilePath(team.id)));
  }

  /** Changes a team in place and saves it; does nothing for an unknown team. */
  update(id: string, change: (team: Team) => void): Team | undefined {
    const team = this.get(id);
    if (!team) return undefined;
    change(team);
    this.save(team);
    return team;
  }
}
