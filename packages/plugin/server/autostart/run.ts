// What the login job does, once: make sure Paseo and the opencode server are up, and when it had to start either, reopen each live
// team's orchestrator (the Paseo bridge loses its bindings when Paseo or opencode restarts). Nothing is ever stopped, restarted or
// moved to another port: a daemon or server that is up is left alone, and then the job does nothing at all.
import { legacyTeamsDir, teamsDir } from '../shared';
import { TeamStore } from '../team/store';
import type { Exec, ExecResult } from './exec';

/** How long each step may take (the job as a whole is bounded by their sum). */
export const LIMITS = { probeMs: 15_000, paseoStartMs: 150_000, opencodeStartMs: 60_000, opencodeUpWaitMs: 30_000, reloadMs: 60_000, settleMs: 3_000, pollMs: 1_000 };

export interface LiveOrchestrator {
  team: string;
  agentId: string;
}

export interface RunDeps {
  exec: Exec;
  /** Whether `url` answers over HTTP within `ms`. */
  answers: (url: string, ms: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  orchestrators: () => LiveOrchestrator[];
  paseo?: string;
  opencode?: string;
  limits?: Partial<typeof LIMITS>;
}

export interface RunOutcome {
  ok: boolean;
  paseo: 'running' | 'started' | 'failed';
  opencode: 'running' | 'started' | 'failed' | 'unknown';
  /** The orchestrators reopened, and the ones that could not be. */
  reloaded: string[];
  reloadFailed: string[];
  summary: string;
}

const firstLine = (text: string): string => (text.split('\n').map(l => l.trim()).find(Boolean) ?? '').slice(0, 200);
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
  const paseo = deps.paseo ?? 'paseo';
  const opencode = deps.opencode ?? 'opencode';
  log('run start');

  /* ---- the Paseo daemon ---- */
  const daemonRunning = async (): Promise<boolean> => {
    const status = await exec(paseo, ['daemon', 'status', '--json'], { timeoutMs: limits.probeMs });
    if (status.code !== 0) return false;
    try {
      return (JSON.parse(status.stdout) as { localDaemon?: string }).localDaemon === 'running';
    } catch {
      return false;
    }
  };
  let paseoState: RunOutcome['paseo'];
  if (await daemonRunning()) {
    paseoState = 'running';
    log('paseo daemon: already running, left alone');
  } else {
    log('paseo daemon: not running, starting it (paseo daemon start)');
    const started = await exec(paseo, ['daemon', 'start', '--timeout', String(Math.max(1, Math.round(limits.paseoStartMs / 1000) - 30))], { timeoutMs: limits.paseoStartMs });
    if (started.timedOut) log(`paseo daemon: start did not finish within ${Math.round(limits.paseoStartMs / 1000)}s`);
    else if (started.code !== 0) log(`paseo daemon: start failed (exit ${started.code}): ${firstLine(started.stderr || started.stdout)}`);
    paseoState = (await daemonRunning()) ? 'started' : 'failed';
    log(paseoState === 'started' ? 'paseo daemon: started' : 'paseo daemon: still not running');
  }

  /* ---- the opencode server ---- */
  const opencodeUrl = async (): Promise<{ url?: string; result: ExecResult }> => {
    const result = await exec(opencode, ['service', 'status'], { timeoutMs: limits.probeMs });
    return { url: result.code === 0 ? URL_IN.exec(result.stdout)?.[0] : undefined, result };
  };
  let opencodeState: RunOutcome['opencode'];
  const first = await opencodeUrl();
  if (first.url) {
    opencodeState = 'running';
    log(`opencode server: already running at ${first.url}${(await deps.answers(first.url, 3000)) ? '' : ' (it does not answer; left alone, never restarted)'}`);
  } else if (first.result.timedOut || first.result.code === 127) {
    opencodeState = 'unknown';
    log(`opencode server: could not be checked (${first.result.timedOut ? 'status timed out' : 'opencode not found'}); not started`);
  } else {
    log('opencode server: not running, starting it (opencode service start)');
    const started = await exec(opencode, ['service', 'start'], { timeoutMs: limits.opencodeStartMs });
    if (started.timedOut) log(`opencode server: start did not finish within ${Math.round(limits.opencodeStartMs / 1000)}s`);
    else if (started.code !== 0) log(`opencode server: start failed (exit ${started.code}): ${firstLine(started.stderr || started.stdout)}`);
    opencodeState = 'failed';
    for (let waited = 0; waited <= limits.opencodeUpWaitMs; waited += limits.pollMs) {
      const now = await opencodeUrl();
      if (now.url && (await deps.answers(now.url, 3000))) { opencodeState = 'started'; break; }
      await sleep(limits.pollMs);
    }
    log(opencodeState === 'started' ? 'opencode server: started' : 'opencode server: still not up');
  }

  /* ---- the orchestrators ---- */
  const reloaded: string[] = [];
  const reloadFailed: string[] = [];
  const started = paseoState === 'started' || opencodeState === 'started';
  const up = paseoState !== 'failed' && opencodeState !== 'failed' && opencodeState !== 'unknown';
  if (!started) {
    log('nothing was started: no orchestrator is reopened');
  } else if (!up) {
    log('Paseo or opencode is not up: no orchestrator is reopened');
  } else {
    await sleep(limits.settleMs);
    for (const { team, agentId } of deps.orchestrators()) {
      const result = await exec(paseo, ['agent', 'reload', agentId], { timeoutMs: limits.reloadMs });
      if (result.code === 0) {
        reloaded.push(agentId);
        log(`team ${team}: orchestrator ${agentId} reopened`);
      } else {
        reloadFailed.push(agentId);
        log(`team ${team}: orchestrator ${agentId} not reopened (${result.timedOut ? 'timed out' : `exit ${result.code}`}): ${firstLine(result.stderr || result.stdout)}`);
      }
    }
    if (!reloaded.length && !reloadFailed.length) log('no live team to reopen');
  }

  const ok = paseoState !== 'failed' && opencodeState !== 'failed';
  const summary = `paseo ${paseoState}, opencode ${opencodeState}${started ? `, ${reloaded.length} orchestrator(s) reopened${reloadFailed.length ? `, ${reloadFailed.length} failed` : ''}` : ', nothing started'}`;
  log(`run done ${ok ? 'ok' : 'failed'}: ${summary}`);
  return { ok, paseo: paseoState, opencode: opencodeState, reloaded, reloadFailed, summary };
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

