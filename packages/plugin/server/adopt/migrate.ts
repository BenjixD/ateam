// `team migrate`: copies teams from the old state folder (~/.local/state/agent-teams/teams) to ~/.agent-teams/teams.
// The old folder is never changed: it stays as the read-only fallback. A team keeps its id, so members that name it still find it.
import { cpSync, existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface MigrateResult {
  id: string;
  action: 'copied' | 'exists' | 'missing' | 'would-copy';
}

/** The ids of the teams in `from`: the folders that have a team.json. */
export function legacyTeamIds(from: string): string[] {
  if (!existsSync(from)) return [];
  return readdirSync(from).filter(id => !id.startsWith('.') && existsSync(join(from, id, 'team.json'))).sort();
}

export function migrateTeams(options: { from: string; to: string; ids?: string[]; dryRun?: boolean; now?: () => Date }): MigrateResult[] {
  const ids = options.ids?.length ? options.ids : legacyTeamIds(options.from);
  return ids.map(id => {
    const source = join(options.from, id);
    const target = join(options.to, id);
    if (id.includes('/') || id.includes('..') || !existsSync(join(source, 'team.json')) || !statSync(source).isDirectory()) return { id, action: 'missing' as const };
    if (existsSync(join(target, 'team.json'))) return { id, action: 'exists' as const };
    if (options.dryRun) return { id, action: 'would-copy' as const };
    cpSync(source, target, { recursive: true, errorOnExist: false, force: false });
    writeFileSync(join(target, '.migrated-from'), `${source}\n${(options.now?.() ?? new Date()).toISOString()}\n`);
    return { id, action: 'copied' as const };
  });
}
