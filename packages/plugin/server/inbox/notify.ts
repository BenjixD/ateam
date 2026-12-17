// A macOS notification for something the user has to know: terminal-notifier when it is installed (it can open the link on a click),
// else osascript. The text always travels as an argument, never inside a script, so nothing in it is run.
import { type Exec, runCommand } from '../autostart/exec';
import { truncate } from '../shared';
import { findProgram } from './which';

export interface Notification { title: string; message: string; url?: string }
export type NotifyResult = 'terminal-notifier' | 'osascript' | 'off' | 'unsupported' | 'failed';

export interface NotifyDeps {
  exec?: Exec;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The folders to look for terminal-notifier in, besides $PATH. */
  extraDirs?: string[];
  exists?: (path: string) => boolean;
  timeoutMs?: number;
}

const SCRIPT = ['on run argv', 'display notification (item 1 of argv) with title (item 2 of argv)', 'end run'];

/** Shows `notification`. Never throws; `AGENT_TEAMS_NO_NOTIFY=1` turns it off. */
export async function notify(notification: Notification, deps: NotifyDeps = {}): Promise<NotifyResult> {
  const env = deps.env ?? process.env;
  if (env.AGENT_TEAMS_NO_NOTIFY === '1') return 'off';
  if ((deps.platform ?? process.platform) !== 'darwin') return 'unsupported';
  const exec = deps.exec ?? runCommand;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const title = truncate(notification.title, 100) || 'agent-teams';
  // A text that starts with a dash would be read as an option by terminal-notifier.
  const message = truncate(notification.message, 240).replace(/^-/, '\u2013') || title;
  try {
    const tn = findProgram('terminal-notifier', { env, extraDirs: deps.extraDirs, exists: deps.exists });
    if (tn) {
      const args = ['-title', title, '-message', message, '-group', 'agent-teams', ...(notification.url ? ['-open', notification.url] : [])];
      const result = await exec(tn, args, { timeoutMs });
      if (result.code === 0) return 'terminal-notifier';
    }
    const result = await exec('osascript', ['-e', SCRIPT[0], '-e', SCRIPT[1], '-e', SCRIPT[2], '--', message, title], { timeoutMs });
    return result.code === 0 ? 'osascript' : 'failed';
  } catch {
    return 'failed';
  }
}
