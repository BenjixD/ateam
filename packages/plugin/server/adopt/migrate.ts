// `team migrate`: copies teams from the old state folder (~/.local/state/agent-teams/teams) to ~/.agent-teams/teams.
// The old folder is never changed (nothing in it is deleted or written): it stays as the read-only fallback. A team keeps its id,
// so members that name it still find it. No symlink is followed: a team with one, or a folder that is one, is refused.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

export interface MigrateResult {
  id: string;
  action: 'copied' | 'exists' | 'missing' | 'would-copy' | 'unsafe';
  /** Why a team was refused. */
  reason?: string;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const lstat = (path: string) => { try { return lstatSync(path); } catch { return undefined; } };

/** The ids of the teams in `from`: the real folders that have a team.json. */
export function legacyTeamIds(from: string): string[] {
  if (!existsSync(from)) return [];
  return readdirSync(from).filter(id => SAFE_ID.test(id) && lstat(join(from, id))?.isDirectory() && lstat(join(from, id, 'team.json'))?.isFile()).sort();
}

/** The first symlink under `dir` (the folder itself included), or undefined. */
function findSymlink(dir: string): string | undefined {
  const own = lstat(dir);
  if (own?.isSymbolicLink()) return dir;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstat(path);
    if (stat?.isSymbolicLink()) return path;
    if (stat?.isDirectory()) {
      const found = findSymlink(path);
      if (found) return found;
    }
  }
  return undefined;
}

const unsafe = (id: string, reason: string): MigrateResult => ({ id, action: 'unsafe', reason });

export function migrateTeams(options: { from: string; to: string; ids?: string[]; dryRun?: boolean; now?: () => Date }): MigrateResult[] {
  const ids = options.ids?.length ? options.ids : legacyTeamIds(options.from);
  const fromStat = lstat(options.from);
  if (fromStat?.isSymbolicLink()) return ids.map(id => unsafe(id, `${options.from} is a symlink`));
  if (lstat(options.to)?.isSymbolicLink()) return ids.map(id => unsafe(id, `${options.to} is a symlink`));
  const fromReal = fromStat ? realpathSync(options.from) : undefined;

  return ids.map(id => {
    if (!SAFE_ID.test(id)) return { id, action: 'missing' as const };
    const source = join(options.from, id);
    const target = join(options.to, id);
    const sourceStat = lstat(source);
    if (!sourceStat || !fromReal) return { id, action: 'missing' as const };
    if (sourceStat.isSymbolicLink()) return unsafe(id, `${source} is a symlink`);
    if (!sourceStat.isDirectory() || !lstat(join(source, 'team.json'))) return { id, action: 'missing' as const };
    if (realpathSync(source) !== join(fromReal, id) || !realpathSync(source).startsWith(fromReal + sep)) return unsafe(id, `${source} is not inside ${options.from}`);
    const link = findSymlink(source);
    if (link) return unsafe(id, `${link} is a symlink`);
    if (lstat(target)) return lstat(join(target, 'team.json')) ? { id, action: 'exists' as const } : unsafe(id, `${target} exists without a team.json`);
    if (options.dryRun) return { id, action: 'would-copy' as const };

    // Into a hidden folder first, then one rename: a stopped copy leaves no half team behind. Only that folder is ever removed.
    mkdirSync(options.to, { recursive: true });
    const staging = join(options.to, `.migrating-${id}`);
    rmSync(staging, { recursive: true, force: true });
    try {
      cpSync(source, staging, { recursive: true, errorOnExist: true, force: false, dereference: false });
      writeFileSync(join(staging, '.migrated-from'), `${source}\n${(options.now?.() ?? new Date()).toISOString()}\n`);
      renameSync(staging, target);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      return unsafe(id, `copy failed: ${(error as Error).message}`);
    }
    return { id, action: 'copied' as const };
  });
}
