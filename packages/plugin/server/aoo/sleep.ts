// An always-on team runs only while the Mac is awake: its timers, the PR gate, the watchdog and the schedules all stop with it. `aoo install`
// says so when the Mac is set to sleep (macOS only; `pmset -g` is read, nothing is changed).
import { type Exec, runCommand } from '../autostart/exec';

/** Minutes the system idles before it sleeps, from the text of `pmset -g` (a `sleep 1 (sleep prevented by ...)` line); undefined when it is not there. */
export function sleepMinutes(pmset: string): number | undefined {
  const match = /^\s*sleep\s+(\d+)\b/m.exec(pmset);
  return match ? Number(match[1]) : undefined;
}

export async function sleepWarning(exec: Exec = runCommand, platform: string = process.platform): Promise<string | undefined> {
  if (platform !== 'darwin') return undefined;
  try {
    const result = await exec('pmset', ['-g'], { timeoutMs: 5000 });
    if (result.code !== 0) return undefined;
    const minutes = sleepMinutes(result.stdout);
    if (minutes === undefined || minutes === 0) return undefined;
    return `Note: this Mac is set to sleep after ${minutes} minute${minutes === 1 ? '' : 's'} idle, and an always-on team does not run while it sleeps (no PR gate, no schedules, no watchdog). It tells you when it is back. To keep the Mac awake: \`sudo pmset -a sleep 0\`, or run \`caffeinate -s\` in a terminal.`;
  } catch {
    return undefined;
  }
}
