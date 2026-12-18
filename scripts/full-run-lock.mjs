// A machine-wide limit on full vitest runs, used by scripts/test-global-setup.mjs (the `globalSetup` of packages/plugin and packages/tui).
//
// Several agents each running a whole suite at once overloaded the laptop (each run is a main process plus up to 3 forked workers).
// A run of the whole suite waits in a first-come, first-served queue (run-queue.mjs, in ~/.agent-teams/locks/vitest, shared by all
// worktrees) and goes when it is among the first SLOTS; a run that has to wait says who is ahead and its place. A run of selected
// files (`vitest run <files>`) is not queued. A run that crashed leaves a ticket that everyone ignores (its pid is gone).
//
// Settings (environment): AGENT_TEAMS_TEST_SLOTS (default 2; 0 turns the limit off), AGENT_TEAMS_TEST_WAIT (seconds to wait for a slot,
// default 180; 0 fails at once), AGENT_TEAMS_TEST_LOCK_DIR (default ~/.agent-teams/locks/vitest).
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { acquire as take, alive, queue, startedAt } from './run-queue.mjs';

export { alive, startedAt };

export const DEFAULT_SLOTS = 2;
export const DEFAULT_WAIT_SECONDS = 180;

/** Options of vitest's CLI that take a value written as a separate argument (`--maxWorkers 2`): that value is not a file filter. */
const VALUE_FLAGS = new Set([
  'c', 'config', 'r', 'root', 't', 'testNamePattern', 'reporter', 'outputFile', 'project', 'dir', 'pool', 'maxWorkers', 'minWorkers',
  'testTimeout', 'hookTimeout', 'retry', 'environment', 'mode', 'exclude', 'sequence', 'bail', 'workspace',
]);
/** Options that choose files other than by name: a run with one is a selected run. */
const SELECTING_FLAGS = new Set(['changed', 'related', 'shard']);

/** Whether the vitest command line (arguments after `node vitest`) runs the whole suite: no file filter, no `--changed`/`--related`/`--shard`, not watch mode. */
export function isFullRun(args) {
  let command;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return false;
    if (arg.startsWith('-')) {
      const name = arg.replace(/^-+/, '').split('=')[0];
      if (SELECTING_FLAGS.has(name) || name === 'watch' || name === 'ui') return false;
      if (!arg.includes('=') && VALUE_FLAGS.has(name) && i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
      continue;
    }
    if (command === undefined && ['run', 'watch', 'dev', 'related', 'bench', 'init', 'list'].includes(arg)) { command = arg; if (arg !== 'run') return false; continue; }
    return false;
  }
  return command !== 'watch';
}

const settings = (options = {}) => {
  const env = options.env ?? process.env;
  return {
    dir: options.dir ?? env.AGENT_TEAMS_TEST_LOCK_DIR ?? join(homedir(), '.agent-teams', 'locks', 'vitest'),
    slots: options.slots ?? Number(env.AGENT_TEAMS_TEST_SLOTS ?? DEFAULT_SLOTS),
    waitSeconds: options.waitSeconds ?? Number(env.AGENT_TEAMS_TEST_WAIT ?? DEFAULT_WAIT_SECONDS),
  };
};

/** Waits for one of the machine's places for a full run; resolves to `release`. Options override the environment settings (see the header). */
export function acquire(options = {}) {
  const { dir, slots, waitSeconds } = settings(options);
  const cwd = options.cwd ?? process.cwd();
  return take({ dir, slots, waitSeconds, cwd, command: options.command ?? `${basename(cwd)}: vitest run`, what: 'full test runs', noExitHook: options.noExitHook, deps: options.deps }).catch(error => {
    throw new Error(`${error.message}\nTry again when one finishes, wait longer with AGENT_TEAMS_TEST_WAIT=<seconds>, or run only the files you touched (\`npx vitest run <files>\`, not limited).`);
  });
}

/** The live runs now, running or waiting, in order. */
export function holders(options = {}) {
  const { dir, slots } = settings(options);
  return queue({ dir, slots, deps: options.deps });
}
