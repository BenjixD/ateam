// How a terminal command tells a plugin that is already running (and idle: it has no timer while nothing is always-on) that something changed:
// the CLI writes `~/.agent-teams/aoo/changed`, and the plugin watches that folder (no timer, no polling: the operating system wakes it).
import { existsSync, watch, writeFileSync, mkdirSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { agentTeamsHome } from '../shared';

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

/** Calls `onChange` (after a short pause, so one install is one call) when the CLI signals. Returns the function that stops watching. */
export function watchAoo(onChange: () => void, env: NodeJS.ProcessEnv = process.env, debounceMs = 150): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inner: FSWatcher | undefined;
  let outer: FSWatcher | undefined;
  let stopped = false;
  const fire = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(onChange, debounceMs);
    timer.unref();
  };
  const attach = (): boolean => {
    try {
      inner = watch(folder(env), { persistent: false }, fire);
      inner.on('error', () => {});
      return true;
    } catch {
      return false;
    }
  };
  if (!existsSync(folder(env)) || !attach()) {
    // The folder does not exist on a machine that never used this: wait for it to appear in its parent.
    try {
      outer = watch(agentTeamsHome(env), { persistent: false }, (_event, name) => {
        if (name !== 'aoo' || !existsSync(folder(env)) || !attach()) return;
        outer?.close();
        outer = undefined;
        fire();
      });
      outer.on('error', () => {});
    } catch {
      // the plugin looks again on its hooks
    }
  }
  return () => {
    stopped = true;
    clearTimeout(timer);
    inner?.close();
    outer?.close();
  };
}
