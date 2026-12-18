// What the sidebar's background work costs, without OpenCode: the same Core (team watchers, the 3 s tick, the GitHub poller) and
// PaseoMonitor (the Paseo dot) the plugin runs, on the real teams folder and the real `paseo`, for a time, in one process. Rendering
// is not part of it. Run several at once to stand for several TUIs (each is one process, as each TUI is).
//
//   /usr/bin/time -l npx vite-node scripts/sidebar-cost.ts -- --seconds 120 --session ses_...   (the bench's own start-up: --seconds 0)
//
// The CPU of the process itself and of the commands it spawned is in `time -l` (user + sys); the counts are printed here.
import * as fs from 'node:fs';
import { Core } from '../src/core';
import { defaultTeamsDir, loadTeams, teamForSession } from '../src/locate';
import { agentsFile, PaseoMonitor, paseoHome, run, type Run } from '../src/paseo';

const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
};
const seconds = Number(arg('seconds', '120'));
const session = arg('session', process.env.OPENCODE_SESSION_ID ?? '');
const teams = loadTeams(defaultTeamsDir());
const team = teamForSession(teams, session);
if (!team) { console.error(`no team has session ${session} as its orchestrator`); process.exit(2); }

const spawned: Record<string, number> = {};
const counting: Run = (file, args, timeoutMs) => {
  const key = `${file} ${args.slice(0, 2).join(' ')}`;
  spawned[key] = (spawned[key] ?? 0) + 1;
  return run(file, args, timeoutMs);
};
const gh: { calls: number } = { calls: 0 };
const now = Date.now();
const core = new Core({
  teamsDir: defaultTeamsDir(),
  runGh: async () => { gh.calls++; return '{}'; },
  // a poll made just now: the bench measures the idle sidebar, not the one GitHub call a start-up may make
  cache: { load: () => ({ fetchedAt: now, lastPollAt: now, prs: {} }), save: () => {} },
});
let changes = 0;
core.onChange(() => { changes++; });
core.start();
const release = core.attach(session);
const paseo = new PaseoMonitor({ run: counting, sharedFile: agentsFile(defaultTeamsDir()), localHome: process.argv.includes('--no-local') ? undefined : paseoHome() });
const stop = paseo.watch(session, team);

setTimeout(() => {
  stop();
  release();
  core.stop();
  const cpu = process.cpuUsage();
  console.log(JSON.stringify({ seconds, session, team: team.id, spawned, ghCalls: gh.calls, changes, ownCpuSeconds: +((cpu.user + cpu.system) / 1e6).toFixed(2), dot: paseo.get(session).state?.label }));
  fs.writeSync(1, '');
  process.exit(0);
}, seconds * 1000);
