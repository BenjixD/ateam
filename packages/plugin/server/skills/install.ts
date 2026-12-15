// `agent-teams skills install`: puts the plugin's skills where Claude Code, opencode and Codex read them. A symlink by default, so
// a `git pull` of this repository updates them; `copy` for a machine without the checkout. Never touches a path it was not asked to.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const SKILL_TARGETS = ['claude', 'opencode', 'codex'] as const;
export type SkillTarget = (typeof SKILL_TARGETS)[number];

/** The three iterm-mcp skills these replace (design 7); `iterm-spawn` stays, for shell panes only (D8). */
export const REPLACED_SKILLS = ['iterm-fanout', 'iterm-project-status', 'iterm-project-teardown'] as const;

/**
 * The skills folder each tool reads. opencode also reads Claude Code's folder, so `claude` covers both; install to `opencode`
 * only when you want them in opencode's own folder (a skill found in both is listed twice).
 */
export function skillsDirOf(target: SkillTarget, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  switch (target) {
    case 'claude': return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'skills');
    case 'opencode': return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'skills');
    case 'codex': return join(env.CODEX_HOME || join(home, '.codex'), 'skills');
  }
}

/** The skills in the plugin's folder: its subfolders that hold a SKILL.md. */
export function listSkills(source: string): string[] {
  return readdirSync(source, { withFileTypes: true })
    .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && existsSync(join(source, entry.name, 'SKILL.md')))
    .map(entry => entry.name)
    .sort();
}

export type SkillAction = 'linked' | 'copied' | 'written' | 'unchanged' | 'replaced' | 'skipped' | 'removed' | 'missing';

export interface SkillResult {
  dir: string;
  skill: string;
  action: SkillAction;
  /** Why it was skipped, or what it replaced. */
  detail?: string;
}

export interface InstallOptions {
  /** The plugin's `skills` folder. */
  source: string;
  /** The skills folders to install into. */
  dirs: string[];
  /** `link` (default) or `copy`. */
  mode?: 'link' | 'copy';
  /** Replace a skill folder or link that is already there and is not ours. */
  force?: boolean;
  /** Remove the symlinks of the iterm-mcp skills these replace (only symlinks into an iterm-mcp checkout; a real folder is left). */
  replaceIterm?: boolean;
  /** Report what would happen and change nothing. */
  dryRun?: boolean;
}

const exists = (path: string) => {
  try { lstatSync(path); return true; } catch { return false; }
};
const isLink = (path: string) => exists(path) && lstatSync(path).isSymbolicLink();

/** Where a symlink points, as an absolute path. */
function linkTarget(path: string): string {
  const target = readlinkSync(path);
  return isAbsolute(target) ? target : resolve(dirname(path), target);
}

const sameText = (a: string, b: string) => {
  try { return readFileSync(join(a, 'SKILL.md'), 'utf8') === readFileSync(join(b, 'SKILL.md'), 'utf8'); } catch { return false; }
};

/** Whether `dest` is already this skill: a link to it, or a copy with the same SKILL.md. */
function isOurs(dest: string, from: string): boolean {
  if (isLink(dest)) return resolve(linkTarget(dest)) === resolve(from);
  return exists(dest) && sameText(dest, from);
}

export function installSkills(options: InstallOptions): SkillResult[] {
  const results: SkillResult[] = [];
  const skills = listSkills(options.source);
  for (const dir of options.dirs) {
    if (!options.dryRun) mkdirSync(dir, { recursive: true });
    for (const skill of skills) {
      const from = resolve(options.source, skill);
      const dest = join(dir, skill);
      let replaced: string | undefined;
      if (exists(dest)) {
        if (isOurs(dest, from) && (options.mode === 'copy') === !isLink(dest)) { results.push({ dir, skill, action: 'unchanged' }); continue; }
        if (!options.force && !isOurs(dest, from)) {
          results.push({ dir, skill, action: 'skipped', detail: `${dest} exists and is not this skill (use --force to replace it)` });
          continue;
        }
        replaced = isLink(dest) ? `link to ${linkTarget(dest)}` : 'a folder';
        if (!options.dryRun) rmSync(dest, { recursive: true, force: true });
      }
      if (!options.dryRun) {
        if (options.mode === 'copy') cpSync(from, dest, { recursive: true });
        else symlinkSync(from, dest, 'dir');
      }
      results.push({ dir, skill, action: replaced ? 'replaced' : options.mode === 'copy' ? 'copied' : 'linked', ...(replaced ? { detail: `was ${replaced}` } : {}) });
    }
    if (options.replaceIterm) {
      for (const skill of REPLACED_SKILLS) {
        const dest = join(dir, skill);
        if (!exists(dest)) { results.push({ dir, skill, action: 'missing' }); continue; }
        if (!isLink(dest) || !/iterm-mcp/.test(linkTarget(dest))) {
          results.push({ dir, skill, action: 'skipped', detail: `${dest} is not a link into an iterm-mcp checkout: left alone` });
          continue;
        }
        const was = linkTarget(dest);
        if (!options.dryRun) rmSync(dest);
        results.push({ dir, skill, action: 'removed', detail: `link to ${was}` });
      }
    }
  }
  return results;
}

/** Removes the plugin's skills from `dirs`: links to them, and copies that are still unchanged. Anything else of the same name stays. */
export function removeSkills(options: Pick<InstallOptions, 'source' | 'dirs' | 'dryRun'>): SkillResult[] {
  const results: SkillResult[] = [];
  for (const dir of options.dirs) {
    for (const skill of listSkills(options.source)) {
      const dest = join(dir, skill);
      if (!exists(dest)) { results.push({ dir, skill, action: 'missing' }); continue; }
      if (!isOurs(dest, resolve(options.source, skill))) {
        results.push({ dir, skill, action: 'skipped', detail: `${dest} is not this skill: left alone` });
        continue;
      }
      if (!options.dryRun) rmSync(dest, { recursive: true, force: true });
      results.push({ dir, skill, action: 'removed' });
    }
  }
  return results;
}

export function describeResults(results: SkillResult[], dryRun = false): string {
  return results.map(r => `${dryRun ? 'would be ' : ''}${r.action.padEnd(9)} ${join(r.dir, r.skill)}${r.detail ? `  (${r.detail})` : ''}`).join('\n') + '\n';
}
