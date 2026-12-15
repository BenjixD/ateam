// `agent-teams agent install`: puts the `orchestrator` opencode agent (agents/orchestrator.md) where opencode reads it, and an
// `agent-teams` command on PATH. A symlink by default, so a `git pull` of this repository updates the agent; `copy` for a machine
// without the checkout. Never overwrites a file it did not make unless asked.
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { SkillResult } from '../skills/install';

export const AGENT_FILE = 'orchestrator.md';
export const CLI_NAME = 'agent-teams';

/** opencode's global agents folder. */
export function agentsDirOf(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'agents');
}

export function defaultBinDir(home: string = homedir()): string {
  return join(home, '.local', 'bin');
}

/** The `agent-teams` command: runs this checkout's bundle. */
export function cliShim(bundle: string): string {
  return `#!/bin/sh\nexec node "${bundle}" "$@"\n`;
}

export function onPath(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PATH ?? '').split(delimiter).some(entry => entry && resolve(entry) === resolve(dir));
}

export interface AgentInstallOptions {
  /** The plugin's `agents/orchestrator.md`. */
  source: string;
  /** The agents folder to install into. */
  dir: string;
  /** Where to put the `agent-teams` command; absent: no command. */
  binDir?: string;
  /** The CLI bundle the command runs. */
  bundle: string;
  /** `link` (default) or `copy`, for the agent file. */
  mode?: 'link' | 'copy';
  /** Replace a file that is already there and is not ours. */
  force?: boolean;
  dryRun?: boolean;
}

const exists = (path: string) => {
  try { lstatSync(path); return true; } catch { return false; }
};
const isLink = (path: string) => exists(path) && lstatSync(path).isSymbolicLink();
const linkTarget = (path: string) => {
  const target = readlinkSync(path);
  return isAbsolute(target) ? target : resolve(dirname(path), target);
};
const readOr = (path: string) => {
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
};

function isOurAgent(dest: string, source: string): boolean {
  if (isLink(dest)) return resolve(linkTarget(dest)) === resolve(source);
  return readOr(dest) === readOr(source);
}

export function installAgent(options: AgentInstallOptions): SkillResult[] {
  const results: SkillResult[] = [];
  const { dir, source, dryRun } = options;
  const dest = join(dir, AGENT_FILE);
  const copy = options.mode === 'copy';
  let replaced: string | undefined;
  let skip = false;
  if (exists(dest)) {
    if (isOurAgent(dest, source) && copy === !isLink(dest)) {
      results.push({ dir, skill: AGENT_FILE, action: 'unchanged' });
      skip = true;
    } else if (!options.force && !isOurAgent(dest, source)) {
      results.push({ dir, skill: AGENT_FILE, action: 'skipped', detail: `${dest} exists and is not this agent (use --force to replace it)` });
      skip = true;
    } else {
      replaced = isLink(dest) ? `link to ${linkTarget(dest)}` : 'a file';
      if (!dryRun) rmSync(dest, { force: true });
    }
  }
  if (!skip) {
    if (!dryRun) {
      mkdirSync(dir, { recursive: true });
      if (copy) copyFileSync(source, dest);
      else symlinkSync(resolve(source), dest, 'file');
    }
    results.push({ dir, skill: AGENT_FILE, action: replaced ? 'replaced' : copy ? 'copied' : 'linked', ...(replaced ? { detail: `was ${replaced}` } : {}) });
  }

  if (options.binDir) {
    const bin = options.binDir;
    const cli = join(bin, CLI_NAME);
    const text = cliShim(resolve(options.bundle));
    const current = exists(cli) && !isLink(cli) ? readOr(cli) : undefined;
    if (current === text) results.push({ dir: bin, skill: CLI_NAME, action: 'unchanged' });
    else if (exists(cli) && !options.force && !(current?.startsWith('#!/bin/sh\nexec node ') && current.includes(CLI_NAME))) {
      results.push({ dir: bin, skill: CLI_NAME, action: 'skipped', detail: `${cli} exists and is not this command (use --force to replace it)` });
    } else {
      const was = exists(cli);
      if (!dryRun) {
        mkdirSync(bin, { recursive: true });
        rmSync(cli, { force: true });
        writeFileSync(cli, text, { mode: 0o755 });
      }
      results.push({ dir: bin, skill: CLI_NAME, action: was ? 'replaced' : 'written', ...(was ? { detail: 'an older agent-teams command' } : {}) });
    }
  }
  return results;
}

/** Removes the agent and the command if they are ours: a link to this agent or an unchanged copy, and the command this writes. */
export function removeAgent(options: Pick<AgentInstallOptions, 'source' | 'dir' | 'binDir' | 'bundle' | 'dryRun'>): SkillResult[] {
  const results: SkillResult[] = [];
  const dest = join(options.dir, AGENT_FILE);
  if (!exists(dest)) results.push({ dir: options.dir, skill: AGENT_FILE, action: 'missing' });
  else if (!isOurAgent(dest, options.source)) results.push({ dir: options.dir, skill: AGENT_FILE, action: 'skipped', detail: `${dest} is not this agent: left alone` });
  else {
    if (!options.dryRun) rmSync(dest, { force: true });
    results.push({ dir: options.dir, skill: AGENT_FILE, action: 'removed' });
  }
  if (options.binDir) {
    const cli = join(options.binDir, CLI_NAME);
    if (!exists(cli)) results.push({ dir: options.binDir, skill: CLI_NAME, action: 'missing' });
    else if (readOr(cli) !== cliShim(resolve(options.bundle))) results.push({ dir: options.binDir, skill: CLI_NAME, action: 'skipped', detail: `${cli} is not this command: left alone` });
    else {
      if (!options.dryRun) rmSync(cli, { force: true });
      results.push({ dir: options.binDir, skill: CLI_NAME, action: 'removed' });
    }
  }
  return results;
}
