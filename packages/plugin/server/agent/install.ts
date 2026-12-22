// `agent-teams agent install`: puts the `orchestrator` opencode agent (agents/orchestrator.md) where opencode reads it, and the
// `ateam` command on PATH, with `agent-teams` beside it as an alias (two shims, one bundle). A symlink by default, so a `git pull` of this repository updates the agent; `copy` for a machine
// without the checkout. Never overwrites a file it did not make unless asked.
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { SkillResult } from '../skills/install';

const AGENT_FILE = 'orchestrator.md';
/** The command names `agent install` writes: `ateam`, and `agent-teams` which stays as an alias. */
export const CLI_NAMES = ['ateam', 'agent-teams'] as const;

export function agentsDirOf(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'agents');
}

export function defaultBinDir(home: string = homedir()): string {
  return join(home, '.local', 'bin');
}

/** The `ateam` / `agent-teams` command: runs this checkout's bundle. */
export function cliShim(bundle: string): string {
  return `#!/bin/sh\nexec node "${bundle}" "$@"\n`;
}

/** The bundle a shim written by `cliShim` runs, or undefined for any other text: the whole file must be the shim, so a foreign wrapper is never taken for ours. */
export function shimBundle(text: string): string | undefined {
  return /^#!\/bin\/sh\nexec node "([^"\n]+agent-teams\.mjs)" "\$@"\n$/.exec(text)?.[1];
}

export function onPath(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PATH ?? '').split(delimiter).some(entry => entry && resolve(entry) === resolve(dir));
}

interface AgentInstallOptions {
  source: string;
  dir: string;
  /** Where to put the `ateam` and `agent-teams` commands; absent: no command. */
  binDir?: string;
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
    const text = cliShim(resolve(options.bundle));
    for (const name of CLI_NAMES) {
      const cli = join(bin, name);
      const current = exists(cli) && !isLink(cli) ? readOr(cli) : undefined;
      if (current === text) results.push({ dir: bin, skill: name, action: 'unchanged' });
      else if (exists(cli) && !options.force && !ours(name, current)) {
        results.push({ dir: bin, skill: name, action: 'skipped', detail: `${cli} exists and is not this command (use --force to replace it)` });
      } else {
        const was = exists(cli);
        if (!dryRun) {
          mkdirSync(bin, { recursive: true });
          rmSync(cli, { force: true });
          writeFileSync(cli, text, { mode: 0o755 });
        }
        results.push({ dir: bin, skill: name, action: was ? 'replaced' : 'written', ...(was ? { detail: `an older ${name} command` } : {}) });
      }
    }
  }
  return results;
}

/** Whether an existing command file is one this installer may replace: for `ateam` a shim exactly as `cliShim` writes it (any checkout); for `agent-teams`, which older versions wrote, the older looser shape as well. */
function ours(name: string, current: string | undefined): boolean {
  if (current === undefined) return false;
  if (shimBundle(current)) return true;
  return name === 'agent-teams' && current.startsWith('#!/bin/sh\nexec node ') && current.includes('agent-teams');
}

/** Removes the agent and the commands if they are ours: a link to this agent or an unchanged copy, and the commands this writes. */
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
    for (const name of CLI_NAMES) {
      const cli = join(options.binDir, name);
      if (!exists(cli)) results.push({ dir: options.binDir, skill: name, action: 'missing' });
      else if (isLink(cli) || readOr(cli) !== cliShim(resolve(options.bundle))) results.push({ dir: options.binDir, skill: name, action: 'skipped', detail: `${cli} is not this command: left alone` });
      else {
        if (!options.dryRun) rmSync(cli, { force: true });
        results.push({ dir: options.binDir, skill: name, action: 'removed' });
      }
    }
  }
  return results;
}
