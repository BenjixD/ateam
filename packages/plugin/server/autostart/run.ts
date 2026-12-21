// What the job does, at login and every few minutes after (the plist's StartInterval): make sure Paseo and the opencode server are up,
// and when it had to start either, reopen each live team's orchestrator (the Paseo bridge loses its bindings when Paseo or opencode
// restarts). Nothing is ever stopped or moved to another port. A daemon or server that is up is left alone and the job does nothing at
// all, with one exception for always-on teams (watchdog.ts): a server that is listed but does not answer is restarted, and an
// always-on orchestrator that is closed or has lost its team tools is reopened and checked.
import { legacyTeamsDir, teamsDir } from '../shared';
import { TeamStore } from '../team/store';
import type { Exec, ExecResult } from './exec';
import { type AlwaysOnTeam, type Memory, runningAgents, type WatchDeps, type WatchLimits, watchAlwaysOn } from './watchdog';

/** How long each step may take (the job as a whole is bounded by their sum). */
const LIMITS = { probeMs: 30_000, paseoStartMs: 150_000, opencodeStartMs: 60_000, opencodeUpWaitMs: 30_000, reloadMs: 60_000, settleMs: 3_000, pollMs: 1_000, restartRecheckMs: 5_000 };

export interface LiveOrchestrator {
  team: string;
  agentId: string;
}

export interface RunDeps {
  exec: Exec;
  /** Whether `url` answers over HTTP within `ms`. */
  answers: (url: string, ms: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  /** The clock the waits are measured on (default Date.now); a test moves it with `sleep`. */
  now?: () => number;
  log: (line: string) => void;
  orchestrators: () => LiveOrchestrator[];
  /** The always-on teams (default none). Their orchestrators are the watchdog's, and are left out of `orchestrators`' reopening. */
  alwaysOn?: () => AlwaysOnTeam[];
  /** `team attach` for an always-on team (default: reports it could not run). */
  attach?: WatchDeps['attach'];
  /** The per-team repair claim shared with the plugin's own pass after a reload (default none). */
  claim?: WatchDeps['claim'];
  memory?: Memory;
  /** Tells the user that the watchdog is about to restart the opencode server (an inbox entry in the job). */
  warn?: (team: AlwaysOnTeam, text: string) => Promise<void>;
  watchLimits?: Partial<WatchLimits>;
  paseo?: string;
  opencode?: string;
  limits?: Partial<typeof LIMITS>;
  /** The lines to log next to a failure that cannot be explained: load, busiest processes, the opencode server's state (default none). */
  evidence?: (target: { url?: string }) => Promise<string[]>;
}

export interface RunOutcome {
  ok: boolean;
  paseo: 'running' | 'started' | 'failed' | 'unknown';
  opencode: 'running' | 'started' | 'failed' | 'unknown';
  /** The orchestrators reopened, and the ones that could not be. */
  reloaded: string[];
  reloadFailed: string[];
  /** The always-on teams: healthy, reopened with their tools checked, and not repaired. */
  alwaysOn: { healthy: string[]; repaired: string[]; failed: string[] };
  summary: string;
}

const firstOutputLine = (text: string): string => (text.split('\n').map(l => l.trim()).find(Boolean) ?? '').slice(0, 200);
const URL_IN = /https?:\/\/[^\s"']+/;

/** The live (not ended) teams' orchestrators, from ~/.agent-teams/teams and the old state folder. */
export function liveOrchestrators(env: NodeJS.ProcessEnv = process.env): LiveOrchestrator[] {
  const dir = teamsDir(env);
  const store = new TeamStore(dir, legacyTeamsDir(env));
  const seen = new Set<string>();
  const out: LiveOrchestrator[] = [];
  for (const team of store.list()) {
    if (team.endedAt) continue;
    const agentId = team.orchestrator?.agentId ?? team.members.find(m => m.label === 'orchestrator')?.agentId;
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    out.push({ team: team.id, agentId });
  }
  return out;
}

export async function runAutostart(deps: RunDeps): Promise<RunOutcome> {
  const { exec, log, sleep } = deps;
  const limits = { ...LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  const paseo = deps.paseo ?? 'paseo';
  const opencode = deps.opencode ?? 'opencode';
  log('run start');
  /** Whether anything was collected: it takes seconds, so what it was collected for is looked at again before anything is acted on. */
  const evidence = async (url?: string): Promise<boolean> => {
    if (!deps.evidence) return false;
    try {
      for (const line of await deps.evidence({ url })) log(line);
    } catch {
      // the evidence is a help; it must never fail the job
    }
    return true;
  };

  /* ---- the Paseo daemon ---- */
  // Only an explicit "stopped" is proof the daemon is down. A timeout, a missing binary, an unreadable answer or any other state
  // ("starting", "stale", ...) is unknown, and unknown starts nothing: a second `paseo daemon start` could mean a second supervisor.
  const daemonProbe = async (): Promise<'running' | 'down' | 'unknown'> => {
    const status = await exec(paseo, ['daemon', 'status', '--json'], { timeoutMs: limits.probeMs });
    if (status.code !== 0) return 'unknown';
    try {
      const state = (JSON.parse(status.stdout) as { localDaemon?: string }).localDaemon;
      return state === 'running' ? 'running' : state === 'stopped' ? 'down' : 'unknown';
    } catch {
      return 'unknown';
    }
  };
  let paseoState: RunOutcome['paseo'];
  const probed = await daemonProbe();
  if (probed === 'running') {
    paseoState = 'running';
    log('paseo daemon: already running, left alone');
  } else if (probed === 'unknown') {
    paseoState = 'unknown';
    log('paseo daemon: its status could not be read (timeout, not found or unexpected answer); not started');
    await evidence();
  } else {
    log('paseo daemon: stopped, starting it (paseo daemon start)');
    const started = await exec(paseo, ['daemon', 'start', '--timeout', String(Math.max(1, Math.round(limits.paseoStartMs / 1000) - 30))], { timeoutMs: limits.paseoStartMs });
    if (started.timedOut) log(`paseo daemon: start did not finish within ${Math.round(limits.paseoStartMs / 1000)}s`);
    else if (started.code !== 0) log(`paseo daemon: start failed (exit ${started.code}): ${firstOutputLine(started.stderr || started.stdout)}`);
    paseoState = (await daemonProbe()) === 'running' ? 'started' : 'failed';
    log(paseoState === 'started' ? 'paseo daemon: started' : 'paseo daemon: still not running');
  }

  /* ---- the opencode server ---- */
  const opencodeUrl = async (timeoutMs: number = limits.probeMs): Promise<{ url?: string; result: ExecResult }> => {
    const result = await exec(opencode, ['service', 'status'], { timeoutMs });
    return { url: result.code === 0 ? URL_IN.exec(result.stdout)?.[0] : undefined, result };
  };
  let opencodeState: RunOutcome['opencode'];
  const alwaysOn = (deps.alwaysOn?.() ?? []);
  // The bounded wait for the server to be up and answering after a start or restart: on the clock, not by counting polls.
  const waitUntilUp = async (): Promise<boolean> => {
    const deadline = now() + limits.opencodeUpWaitMs;
    for (;;) {
      const left = deadline - now();
      if (left <= 0) return false;
      const current = await opencodeUrl(Math.min(limits.probeMs, left));
      const remaining = deadline - now();
      if (current.url && remaining > 0 && (await deps.answers(current.url, Math.min(3000, remaining)))) return true;
      if (deadline - now() <= 0) return false;
      await sleep(Math.min(limits.pollMs, Math.max(0, deadline - now())));
    }
  };
  const restartOpencode = async (): Promise<boolean> => {
    const restarted = await exec(opencode, ['service', 'restart'], { timeoutMs: limits.opencodeStartMs });
    if (restarted.timedOut) log(`opencode server: restart did not finish within ${Math.round(limits.opencodeStartMs / 1000)}s`);
    else if (restarted.code !== 0) log(`opencode server: restart failed (exit ${restarted.code}): ${firstOutputLine(restarted.stderr || restarted.stdout)}`);
    return waitUntilUp();
  };
  const first = await opencodeUrl();
  if (first.url) {
    opencodeState = 'running';
    if (await deps.answers(first.url, 3000)) {
      log(`opencode server: already running at ${first.url}`);
    } else if (!alwaysOn.some(t => !t.paused)) {
      log(`opencode server: already running at ${first.url} (it does not answer; left alone, never restarted${alwaysOn.length ? ': every always-on team is paused' : ''})`);
      await evidence(first.url);
    } else {
      // Only with an always-on team to keep up, and only after it failed to answer three times in a row: a slow server is not a dead one.
      let answering = false;
      for (let attempt = 1; attempt < 3 && !answering; attempt++) {
        await sleep(limits.restartRecheckMs);
        answering = await deps.answers(first.url, 3000);
      }
      if (answering) {
        await evidence(first.url);
        log(`opencode server: at ${first.url}, slow to answer but up; left alone`);
      } else if ((await evidence(first.url)) && (await deps.answers(first.url, 3000))) {
        log(`opencode server: at ${first.url} answered again while the evidence was collected; left alone, not restarted`);
      } else {
        log(`opencode server: listed at ${first.url} but not answering (3 tries), and ${alwaysOn.filter(t => !t.paused).length} always-on team(s) need it: restarting it (opencode service restart)`);
        opencodeState = (await restartOpencode()) ? 'started' : 'failed';
        log(opencodeState === 'started' ? 'opencode server: restarted' : 'opencode server: still not up');
      }
    }
  } else if (first.result.timedOut || first.result.code === 127) {
    opencodeState = 'unknown';
    log(`opencode server: could not be checked (${first.result.timedOut ? 'status timed out' : 'opencode not found'}); not started`);
    await evidence();
  } else {
    log('opencode server: not running, starting it (opencode service start)');
    const started = await exec(opencode, ['service', 'start'], { timeoutMs: limits.opencodeStartMs });
    if (started.timedOut) log(`opencode server: start did not finish within ${Math.round(limits.opencodeStartMs / 1000)}s`);
    else if (started.code !== 0) log(`opencode server: start failed (exit ${started.code}): ${firstOutputLine(started.stderr || started.stdout)}`);
    opencodeState = (await waitUntilUp()) ? 'started' : 'failed';
    log(opencodeState === 'started' ? 'opencode server: started' : 'opencode server: still not up');
  }

  /* ---- the orchestrators ---- */
  const reloaded: string[] = [];
  const reloadFailed: string[] = [];
  const started = paseoState === 'started' || opencodeState === 'started';
  const up = paseoState !== 'failed' && paseoState !== 'unknown' && opencodeState !== 'failed' && opencodeState !== 'unknown';
  // An always-on team is the watchdog's (a paused one is nobody's: it stays as it is).
  const owned = new Set(alwaysOn.map(t => t.team));
  const watched = alwaysOn.filter(t => !t.paused);
  const reopenNormal = async () => {
    for (const { team, agentId } of deps.orchestrators().filter(o => !owned.has(o.team))) {
      const result = await exec(paseo, ['agent', 'reload', agentId], { timeoutMs: limits.reloadMs });
      if (result.code === 0) {
        reloaded.push(agentId);
        log(`team ${team}: orchestrator ${agentId} reopened`);
      } else {
        reloadFailed.push(agentId);
        log(`team ${team}: orchestrator ${agentId} not reopened (${result.timedOut ? 'timed out' : `exit ${result.code}`}): ${firstOutputLine(result.stderr || result.stdout)}`);
      }
    }
  };
  if (!started) {
    log('nothing was started: no orchestrator is reopened');
  } else if (!up) {
    log('Paseo or opencode is not up: no orchestrator is reopened');
  } else {
    await sleep(limits.settleMs);
    await reopenNormal();
    if (!reloaded.length && !reloadFailed.length && !alwaysOn.length) log('no live team to reopen');
  }

  /* ---- the always-on teams (the watchdog) ---- */
  const watch: RunOutcome['alwaysOn'] = { healthy: [], repaired: [], failed: [] };
  if (alwaysOn.length) {
    const paused = alwaysOn.filter(t => t.paused);
    if (paused.length) log(`always-on: ${paused.map(t => t.team).join(', ')} paused, left alone`);
    if (!up) {
      log(`Paseo or opencode is not up: ${watched.length} always-on team(s) cannot be checked`);
      watch.failed.push(...watched.map(t => t.team));
    } else if (watched.length) {
      if (started) await sleep(limits.settleMs);
      const watchDeps: WatchDeps = {
        exec, sleep, now, log, paseo,
        attach: deps.attach ?? (async () => ({ ok: false, detail: 'team attach is not available to this job' })),
        restartServer: async () => { log('opencode server: restarting it for an always-on orchestrator (opencode service restart)'); return restartOpencode(); },
        memory: deps.memory, limits: deps.watchLimits, claim: deps.claim, warn: deps.warn,
        running: () => runningAgents(exec, paseo, 15_000),
      };
      const first = await watchAlwaysOn(watchDeps, watched, { force: started });
      Object.assign(watch, { healthy: first.healthy, repaired: first.repaired, failed: first.failed });
      if (first.restarted && !started) {
        // The restart lost every binding, not only the sick team's: the always-on teams decided before it (healthy, repaired or failed,
        // whatever they were) and the normal teams are reopened again.
        const earlier = new Set(first.beforeRestart);
        log('the opencode server was restarted by the watchdog: reopening the other orchestrators too');
        await reopenNormal();
        const again = await watchAlwaysOn({ ...watchDeps, restartServer: undefined }, watched.filter(t => earlier.has(t.team)), { force: true });
        const keep = (list: string[]) => list.filter(team => !earlier.has(team));
        watch.healthy = [...keep(first.healthy), ...again.healthy];
        watch.repaired = [...keep(first.repaired), ...again.repaired];
        watch.failed = [...keep(first.failed), ...again.failed];
      }
    }
  }

  const ok = up && !watch.failed.length;
  const watchSummary = alwaysOn.length ? `, always-on: ${watch.healthy.length} healthy, ${watch.repaired.length} reopened${watch.failed.length ? `, ${watch.failed.length} failed` : ''}` : '';
  const summary = `paseo ${paseoState}, opencode ${opencodeState}${started ? `, ${reloaded.length} orchestrator(s) reopened${reloadFailed.length ? `, ${reloadFailed.length} failed` : ''}` : ', nothing started'}${watchSummary}`;
  log(`run done ${ok ? 'ok' : 'failed'}: ${summary}`);
  return { ok, paseo: paseoState, opencode: opencodeState, reloaded, reloadFailed, alwaysOn: watch, summary };
}

/** Whether `url` answers over HTTP (any status below 500) within `ms`. */
export async function httpAnswers(url: string, ms: number): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(ms) });
    await response.body?.cancel();
    return response.status < 500;
  } catch {
    return false;
  }
}

