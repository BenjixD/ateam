// The launchd job that starts Paseo at login: its label, its plist and where it goes.
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const LABEL = 'io.github.benjixd.agent-teams.paseo';

export const launchAgentsDir = (home: string = homedir()): string => join(home, 'Library', 'LaunchAgents');
export const plistPath = (dir: string = launchAgentsDir()): string => join(dir, `${LABEL}.plist`);

const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export interface PlistOptions {
  /** The node that runs the bundle. */
  node: string;
  /** The CLI bundle (dist/agent-teams.mjs): the job runs `autostart run` from it. */
  bundle: string;
  /** PATH for the job: launchd gives it only /usr/bin:/bin, and paseo and opencode live elsewhere. */
  path: string;
  home: string;
  logsDir: string;
}

/** How often the job runs after login: it is the watchdog for always-on teams, and does nothing when everything is up. */
export const START_INTERVAL_SECONDS = 120;

/**
 * RunAtLoad and StartInterval (launchd skips a start while the last run is still going). There is no KeepAlive: `paseo daemon start` leaves Paseo's own supervisor running, and that supervisor restarts
 * the worker when it crashes, so launchd supervising it too would be two supervisors. AbandonProcessGroup keeps launchd from
 * killing that supervisor when this short job exits.
 */
export function buildPlist(options: PlistOptions): string {
  const args = [options.node, options.bundle, 'autostart', 'run'];
  const env: Array<[string, string]> = [['PATH', options.path], ['HOME', options.home]];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(a => `    <string>${escapeXml(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${START_INTERVAL_SECONDS}</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${k}</key>\n    <string>${escapeXml(v)}</string>`).join('\n')}
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(options.logsDir, 'autostart.launchd.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(options.logsDir, 'autostart.launchd.log'))}</string>
</dict>
</plist>
`;
}

/** PATH for the job: the folders of the programs it runs, then the system's. */
export function jobPath(programs: Array<string | undefined>, base = '/usr/bin:/bin:/usr/sbin:/sbin'): string {
  const dirs = programs.filter((p): p is string => Boolean(p) && p!.includes('/')).map(p => dirname(p));
  return [...new Set([...dirs, ...base.split(':')])].join(':');
}
