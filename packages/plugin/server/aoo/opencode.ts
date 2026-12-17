// Opening a team's orchestrator session in this terminal (`aoo attach`): find the `opencode` the user's shell would run, and call it the
// way the installed version wants. The command may run where PATH is not the shell's (a wrapper, a job), so a bare `spawn('opencode')` is not enough.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { runCommand, type Exec } from '../autostart/exec';

export interface FindDeps {
  exec?: Exec;
  home?: string;
  /** Whether this path is a program that can be run. */
  runnable?: (file: string) => boolean;
  /** Where the running node lives: the npm global bin of a version manager sits next to it. */
  nodePath?: string;
}

export type Found = { path: string; via: string } | { tried: string[] };

const isRunnable = (file: string): boolean => {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** `$OPENCODE_BIN` (or `$AGENT_TEAMS_OPENCODE_BIN`, which autostart reads), then PATH, then the usual install places, then a login shell's `command -v`. */
export async function findOpencode(env: NodeJS.ProcessEnv, deps: FindDeps = {}): Promise<Found> {
  const home = deps.home ?? homedir();
  const runnable = deps.runnable ?? isRunnable;
  const exec = deps.exec ?? runCommand;
  const tried: string[] = [];
  const explicit = env.OPENCODE_BIN || env.AGENT_TEAMS_OPENCODE_BIN;
  if (explicit) {
    if (runnable(explicit)) return { path: explicit, via: 'OPENCODE_BIN' };
    tried.push(`${explicit} (OPENCODE_BIN)`);
  }
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const file = join(dir, 'opencode');
    if (runnable(file)) return { path: file, via: 'PATH' };
  }
  tried.push('PATH');
  const places = [
    join(home, '.opencode', 'bin', 'opencode'),
    '/opt/homebrew/bin/opencode',
    '/usr/local/bin/opencode',
    join(home, '.local', 'bin', 'opencode'),
    ...(env.NPM_CONFIG_PREFIX ? [join(env.NPM_CONFIG_PREFIX, 'bin', 'opencode')] : []),
    join(home, '.npm-global', 'bin', 'opencode'),
    join(dirname(deps.nodePath ?? process.execPath), 'opencode'),
  ];
  for (const file of places) {
    if (runnable(file)) return { path: file, via: 'an install place' };
    if (!tried.includes(file)) tried.push(file);
  }
  const shell = env.SHELL || '/bin/zsh';
  const result = await exec(shell, ['-lic', 'command -v opencode'], { timeoutMs: 5_000, env });
  const line = result.stdout.split('\n').map(l => l.trim()).filter(l => l.startsWith('/')).pop();
  if (line && runnable(line)) return { path: line, via: 'a login shell' };
  tried.push(`${shell} -lic 'command -v opencode'`);
  return { tried };
}

export const notFoundMessage = (tried: string[]): string => `agent-teams: could not find opencode. Tried ${tried.join(', ')}. Set OPENCODE_BIN=/path/to/opencode and run again.\n`;

/**
 * The arguments that open a session in the installed opencode. opencode 2 has no `attach` subcommand (the TUI itself connects to the
 * background service and takes `--session`; `opencode attach` would print the help and do nothing); an older one opens it with `attach`.
 */
export async function sessionArgs(opencode: string, sessionId: string, env: NodeJS.ProcessEnv, exec: Exec = runCommand): Promise<string[]> {
  const help = await exec(opencode, ['--help'], { timeoutMs: 10_000, env });
  const hasAttach = help.code === 0 && /^\s+(?:opencode\s+)?attach\b/m.test(help.stdout);
  return hasAttach ? ['attach', '--session', sessionId] : ['--session', sessionId];
}

export interface OpenDeps extends FindDeps {
  /** The terminal's own streams are what the TUI uses; tests give their own `spawn`. */
  start?: (file: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }) => Promise<number>;
  err?: (text: string) => void;
}

const startInherited = (file: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }): Promise<number> => new Promise(resolve => {
  const child = spawn(file, args, { stdio: 'inherit', ...options });
  child.on('error', error => {
    process.stderr.write(`agent-teams: could not run ${file} (${error.message}).\n`);
    resolve(127);
  });
  child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
});

/**
 * The default `openSession`: the opencode TUI on this terminal, in the team's directory when it is still there. Quitting it ends only the TUI;
 * the session keeps running in the opencode service. 127 when opencode cannot be found or started.
 */
export async function openOpencode(sessionId: string, env: NodeJS.ProcessEnv, directory?: string, deps: OpenDeps = {}): Promise<number> {
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const found = await findOpencode(env, deps);
  if ('tried' in found) {
    err(notFoundMessage(found.tried));
    return 127;
  }
  const args = await sessionArgs(found.path, sessionId, env, deps.exec);
  const cwd = directory && existsSync(directory) ? directory : undefined;
  return (deps.start ?? startInherited)(found.path, args, { ...(cwd ? { cwd } : {}), env });
}
