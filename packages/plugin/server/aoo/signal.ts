// How a terminal command tells a plugin that is already running (and idle: it has no timer while nothing is always-on) that something changed:
// the CLI writes `~/.agent-teams/aoo/changed`, and the plugin watches that folder (no timer, no polling: the operating system wakes it).
import { existsSync, mkdirSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentTeamsHome } from '../shared';

const SETTLE_MS = 500;

const folder = (env: NodeJS.ProcessEnv): string => join(agentTeamsHome(env), 'aoo');

/** Called by `aoo install|uninstall|enable|disable` once they changed something. Never throws: the plugin also looks again on its next hook. */
export function signalAoo(env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): void {
  try {
    mkdirSync(folder(env), { recursive: true });
    writeFileSync(join(folder(env), 'changed'), now().toISOString() + '\n');
  } catch {
    // not signalled
  }
}

/**
 * Calls `onChange` (after a short pause, so one install is one call) when the CLI signals. Returns the function that stops watching.
 * On a machine that never used this the folder, and even `~/.agent-teams`, does not exist: the nearest folder that does is watched, and the
 * watch moves one level down each time the next one appears (the operating system wakes it; nothing polls).
 */
export function watchAoo(onChange: () => void, env: NodeJS.ProcessEnv = process.env, debounceMs = 150): () => void {
  const target = folder(env);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const fire = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(onChange, debounceMs);
    timer.unref();
  };
  /** The deepest folder on the way to `target` that exists, and the name of the next one down (none when it is `target`). */
  const nearest = (): { dir: string; next?: string } => {
    let dir = target;
    let next: string | undefined;
    while (!existsSync(dir) && dirname(dir) !== dir) {
      next = basename(dir);
      dir = dirname(dir);
    }
    return { dir, ...(dir === target ? {} : { next }) };
  };
  /** `moved`: the watch was on a folder above, and the next one down has appeared since (so the signal may be there already). */
  const track = (moved = false): void => {
    watcher?.close();
    watcher = undefined;
    clearTimeout(settle);
    if (stopped) return;
    const { dir, next } = nearest();
    try {
      watcher = watch(dir, { persistent: false }, () => {
        if (next === undefined) return fire();
        if (nearest().dir !== dir) track(true); // the event's name is not trusted: the system may report a different one, or merge several
      });
      watcher.on('error', () => {});
    } catch {
      return; // the plugin looks again on its hooks
    }
    // What was created between looking and watching is not reported, and a new watch takes a moment to start: look again now and once more
    // shortly after (one timer, not a poll; the last folder needs no more: a signal there is an event, or `moved` says it may be there already).
    if (next !== undefined) {
      if (nearest().dir !== dir) return track(true);
      settle = setTimeout(() => { if (nearest().dir !== dir) track(true); }, SETTLE_MS);
      settle.unref();
    }
    if (next === undefined && moved) fire();
  };
  track();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(settle);
    watcher?.close();
  };
}
