// The watchdog part of the autostart job: an always-on team's orchestrator that is closed, errored, gone or without its team tools is
// reopened (`paseo agent reload`, then `team attach`) and the tools are checked afterwards. A healthy one costs one `paseo agent
// inspect` and one file read: no turn, no reload. Normal teams never come through here.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { faultHolds, readFault } from '../team/faultFile';
import { isBridgeError } from '../team/providerFault';
import { join } from 'node:path';
import { agentTeamsHome, legacyTeamsDir, teamsDir } from '../shared';
import { TeamStore } from '../team/store';
import { isPaused, listAlwaysOnTeams } from '../team/alwaysOn';
import type { Exec } from './exec';

export interface AlwaysOnTeam {
  team: string;
  agentId: string;
  /** The team's folder: where the plugin leaves the record of the tools it gave the orchestrator. */
  folder: string;
  /** Paused by the user or the budget guard: not watched, and not reopened by anything else either. */
  paused?: boolean;
}

/** What the plugin writes in the team's folder every time the orchestrator's session opens: the tools it handed to Paseo then. */
export const TOOLS_FILE = 'orchestrator-tools.json';
/** A tool every orchestrator is given, so a record without it is not the team's tools. */
const TEAM_TOOL = 'task_send';

export interface ToolsRecord {
  agentId: string;
  at: string;
  tools: string[];
}

export function readToolsRecord(folder: string): ToolsRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(join(folder, TOOLS_FILE), 'utf8')) as Partial<ToolsRecord>;
    return typeof record.agentId === 'string' && typeof record.at === 'string' && Array.isArray(record.tools) ? (record as ToolsRecord) : undefined;
  } catch {
    return undefined;
  }
}

/** Called by the plugin when an orchestrator's session opens (a reopen included): the tools it hands Paseo for that session. Never throws. */
export function writeToolsRecord(folder: string, agentId: string, tools: string[], at: Date = new Date()): void {
  try {
    mkdirSync(folder, { recursive: true });
    const file = join(folder, TOOLS_FILE);
    writeFileSync(`${file}.tmp`, JSON.stringify({ agentId, at: at.toISOString(), tools } satisfies ToolsRecord), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch {
    // a record that cannot be written only means the watchdog cannot verify; it must never break the open
  }
}

/** The live always-on teams (`listAlwaysOnTeams`), paused ones marked: a paused team is left exactly as it is. */
export function alwaysOnTeams(env: NodeJS.ProcessEnv = process.env): AlwaysOnTeam[] {
  const store = new TeamStore(teamsDir(env), legacyTeamsDir(env));
  const out: AlwaysOnTeam[] = [];
  for (const team of listAlwaysOnTeams(store)) {
    const agentId = team.orchestrator?.agentId ?? team.members.find(m => m.label === 'orchestrator')?.agentId;
    if (agentId) out.push({ team: team.id, agentId, folder: store.folder(team.id), ...(isPaused(team) ? { paused: true } : {}) });
  }
  return out;
}

type AgentState = 'idle' | 'running' | 'closed' | 'error' | 'archived' | 'missing' | 'unknown';

/** What Paseo says about the agent. Only a clear answer counts: a timeout or an unreadable one is `unknown`, and unknown repairs nothing. */
async function agentState(exec: Exec, paseo: string, agentId: string, timeoutMs: number): Promise<AgentState> {
  const result = await exec(paseo, ['agent', 'inspect', agentId, '--json'], { timeoutMs });
  if (result.timedOut || result.code === 127 || result.code === null) return 'unknown';
  if (result.code !== 0) return /not found|no agent|unknown agent/i.test(result.stderr + result.stdout) ? 'missing' : 'unknown';
  try {
    const parsed = JSON.parse(result.stdout) as { Status?: string; status?: string; Archived?: boolean; archived?: boolean };
    if (parsed.Archived === true || parsed.archived === true) return 'archived';
    const status = (parsed.Status ?? parsed.status ?? '').toLowerCase();
    return status === 'idle' || status === 'running' || status === 'closed' || status === 'error' ? status : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The statuses of an agent that Paseo reports for sure: a running turn, or none. Any other (unknown, missing, starting) is not known. */
const KNOWN = new Set(['running', 'idle', 'closed', 'error']);

/**
 * How many agents on the machine are active: running a turn, or with background work (`paseo ls --global --background --json`, every
 * directory, background agents included: a restart of the server ends them all). undefined when Paseo cannot say: that is not zero.
 */
export async function runningAgents(exec: Exec, paseo: string, timeoutMs: number): Promise<number | undefined> {
  const result = await exec(paseo, ['ls', '--global', '--background', '--json'], { timeoutMs });
  if (result.timedOut || result.code !== 0) return undefined;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    let active = 0;
    for (const a of parsed) {
      const agent = a as { status?: unknown; backgroundWork?: { count?: unknown } } | null;
      const background = agent?.backgroundWork?.count;
      // A record that cannot be classified (another status, none, a background count that is no number) makes the whole answer unknown, never zero.
      if (typeof agent?.status !== 'string' || !KNOWN.has(agent.status) || !(background === undefined || typeof background === 'number')) return undefined;
      if (agent!.status === 'running' || (typeof background === 'number' && background > 0)) active++;
    }
    return active;
  } catch {
    return undefined;
  }
}

export interface AttachResult {
  ok: boolean;
  detail: string;
}

export { isBridgeError };

/** Where the memory keeps when the watchdog last restarted the opencode server (it is no team's name). */
const RESTART_KEY = '(opencode server restart)';

export interface WatchLimits {
  inspectMs: number;
  reloadMs: number;
  attachMs: number;
  /** How long to wait for the tools record after the reopen. */
  toolsWaitMs: number;
  pollMs: number;
  /** After a repair that did not verify, the same team is not repaired again for this long (a loop of reloads helps nobody). */
  cooldownMs: number;
  /** Before it restarts the server, the watchdog waits this long at most for the agents that are running a turn to finish, looking every `busyPollMs`. */
  busyWaitMs: number;
  busyPollMs: number;
  /** The server is not restarted again by the watchdog within this long of its last restart. */
  restartGapMs: number;
}

export const WATCH_LIMITS: WatchLimits = { inspectMs: 30_000, reloadMs: 60_000, attachMs: 150_000, toolsWaitMs: 30_000, pollMs: 1_000, cooldownMs: 10 * 60_000, busyWaitMs: 60_000, busyPollMs: 10_000, restartGapMs: 30 * 60_000 };

/** When each team was last repaired without the tools being verified: the cooldown's memory, across runs. */
export interface Memory {
  get(team: string): number | undefined;
  set(team: string, at: number | undefined): void;
}

export function fileMemory(env: NodeJS.ProcessEnv = process.env): Memory {
  const file = join(agentTeamsHome(env), 'logs', 'autostart-watchdog.json');
  const load = (): Record<string, number> => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>;
    } catch {
      return {};
    }
  };
  return {
    get: team => load()[team],
    set: (team, at) => {
      try {
        const all = load();
        if (at === undefined) delete all[team]; else all[team] = at;
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
      } catch {
        // the memory only spares reloads; losing it must not fail the job
      }
    },
  };
}

export interface WatchDeps {
  exec: Exec;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
  paseo: string;
  /** `team attach` for the team: rebinds the orchestrator and runs its checks. `recover` is `--recover`: archive and import the session again. */
  attach: (team: string, options?: { recover?: boolean }) => Promise<AttachResult>;
  /** Restarts the opencode server and waits for it (true when it answers again). Called at most once per run. */
  restartServer?: () => Promise<boolean>;
  /** Tells the user, before the restart, that it is coming and that it ends every running turn. Never throws. */
  warn?: (team: AlwaysOnTeam, text: string) => Promise<void>;
  /** How many agents are active now (undefined: not known, which counts as busy: the server is restarted only on a count of 0). */
  running?: () => Promise<number | undefined>;
  readTools?: (folder: string) => ToolsRecord | undefined;
  memory?: Memory;
  limits?: Partial<WatchLimits>;
  /**
   * Takes the team's repair claim: a release function, or undefined when another pass (another process too) has it, and the team is
   * then left to that pass. Held from the look at the team to the end of its repair, so two passes never reopen the same one.
   */
  claim?: (team: AlwaysOnTeam) => Promise<(() => void) | undefined>;
}

export interface WatchOutcome {
  healthy: string[];
  /** Reopened, with the team tools checked. */
  repaired: string[];
  /** Not repaired, or repaired without the tools showing up. */
  failed: string[];
  /** Whether the opencode server was restarted on the way: every other orchestrator lost its binding with it. */
  restarted: boolean;
  /** The teams decided (healthy, repaired or failed) before that restart: it took their bindings too, so they need reopening again. */
  beforeRestart: string[];
}

const firstLine = (text: string): string => (text.split('\n').map(l => l.trim()).find(Boolean) ?? '').slice(0, 200);

/**
 * `force` is set when this run started Paseo or the opencode server: the bridge lost every binding then, so each always-on
 * orchestrator is reopened whatever it looks like. Otherwise one is reopened only when Paseo has it closed, errored, archived or gone,
 * or the plugin has no record of the tools it gave this agent. A busy orchestrator with its tools is never touched.
 */
export async function watchAlwaysOn(deps: WatchDeps, teams: AlwaysOnTeam[], options: { force: boolean }): Promise<WatchOutcome> {
  const limits = { ...WATCH_LIMITS, ...deps.limits };
  const readTools = deps.readTools ?? readToolsRecord;
  const memory = deps.memory ?? { get: () => undefined, set: () => undefined };
  const outcome: WatchOutcome = { healthy: [], repaired: [], failed: [], restarted: false, beforeRestart: [] };

  const hasTools = (team: AlwaysOnTeam, since?: number): boolean => {
    const record = readTools(team.folder);
    if (!record || record.agentId !== team.agentId || !record.tools.includes(TEAM_TOOL)) return false;
    return since === undefined || Date.parse(record.at) >= since;
  };

  // After a restart of the server by this pass every orchestrator behind it lost its binding too: the rest are reopened whatever they look like.
  let force = options.force;
  let forcedBy = 'Paseo or opencode was started';
  for (const team of teams) {
    const release = deps.claim ? await deps.claim(team) : () => undefined;
    if (!release) {
      deps.log(`always-on ${team.team}: another pass is repairing it; left to that pass`);
      continue;
    }
    try {
      const state = await agentState(deps.exec, deps.paseo, team.agentId, limits.inspectMs);
      if (state === 'unknown') {
        // Not knowing is no reason to repair, unless every binding was lost anyway: then the known agent id is reopened.
        if (!force) {
          deps.log(`always-on ${team.team}: Paseo's answer about ${team.agentId} could not be read; left alone`);
          outcome.failed.push(team.team);
          continue;
        }
        deps.log(`always-on ${team.team}: Paseo's answer about ${team.agentId} could not be read, but the bindings were lost: reopening it anyway`);
      }
      // An agent whose last turn failed sits in `error` until the next one. When the plugin saw that turn fail on the model provider (a key, a
      // limit, an unavailable model, no connection), a reopen cannot help and `team attach` would only say so again: it is left alone, and the
      // plugin has told the user (provider-fault.json, cleared by the next completed turn).
      const fault = readFault(team.folder);
      if (!force && state === 'error' && faultHolds(fault, team.agentId, deps.now())) {
        deps.log(`always-on ${team.team}: its model provider refuses the turns (${fault.kind}: ${fault.message}); not reopened, a reopen cannot help`);
        outcome.healthy.push(team.team);
        continue;
      }
      const down = state === 'closed' || state === 'error' || state === 'archived' || state === 'missing';
      const toolless = !down && !hasTools(team);
      if (!force && !down && !toolless) {
        outcome.healthy.push(team.team);
        continue;
      }
      const why = force ? forcedBy : down ? `the orchestrator is ${state}` : 'no record that it has the team tools';
      const lastFailure = memory.get(team.team);
      if (!force && lastFailure !== undefined && deps.now() - lastFailure < limits.cooldownMs) {
        deps.log(`always-on ${team.team}: ${why}, but the last repair did not verify ${Math.round((deps.now() - lastFailure) / 1000)}s ago; waiting`);
        outcome.failed.push(team.team);
        continue;
      }

      const began = deps.now();
      deps.log(`always-on ${team.team}: ${why}; reopening ${team.agentId} (paseo agent reload, then team attach)`);
      const reopen = async (recover = false): Promise<AttachResult & { bridge: boolean }> => {
        if (!recover) {
          const reload = await deps.exec(deps.paseo, ['agent', 'reload', team.agentId], { timeoutMs: limits.reloadMs });
          if (reload.code !== 0) {
            const text = firstLine(reload.stderr || reload.stdout);
            deps.log(`always-on ${team.team}: reload ${reload.timedOut ? 'timed out' : `failed (exit ${reload.code})`}: ${text}`);
            // A bridge error is not helped by attaching: the caller restarts the server first.
            if (isBridgeError(text)) return { ok: false, detail: text, bridge: true };
            deps.log(`always-on ${team.team}: team attach goes on`);
          }
        }
        const attached = await deps.attach(team.team, recover ? { recover: true } : undefined);
        deps.log(`always-on ${team.team}: team attach${recover ? ' --recover' : ''} ${attached.ok ? 'ok' : 'failed'}: ${attached.detail}`);
        return { ...attached, bridge: !attached.ok && isBridgeError(attached.detail) };
      };
      /** Waits up to `busyWaitMs` for no agent to be active; the count it ended on (undefined: it could not be told, which is not quiet). */
      const quietServer = async (t: AlwaysOnTeam): Promise<number | undefined> => {
        let busy = await deps.running?.();
        const waitUntil = deps.now() + limits.busyWaitMs;
        while (busy !== 0 && deps.now() < waitUntil) {
          await deps.sleep(Math.min(limits.busyPollMs, Math.max(0, waitUntil - deps.now())));
          busy = await deps.running?.();
        }
        if (busy !== 0) deps.log(`always-on ${t.team}: ${busy === undefined ? 'Paseo cannot say whether a turn is running' : `${busy} agent(s) still active after ${Math.round(limits.busyWaitMs / 1000)}s`}; the opencode server is not restarted now`);
        else deps.log(`always-on ${t.team}: no turn is running`);
        return busy;
      };
      let attached = await reopen();
      if (attached.bridge) {
        // The opencode server holds another definition of a Paseo tool than the one bound now: a restart (once per run, and not again
        // within `restartGapMs` of the last) is the cure, at once and not after the team's cooldown; then one more try, then --recover.
        const lastRestart = memory.get(RESTART_KEY);
        const tooSoon = lastRestart !== undefined && deps.now() - lastRestart < limits.restartGapMs;
        if (deps.restartServer && !outcome.restarted && tooSoon) {
          deps.log(`always-on ${team.team}: the Paseo tool bridge fails, but the server was restarted ${Math.round((deps.now() - lastRestart!) / 60_000)} min ago: not restarted again`);
        } else if (deps.restartServer && !outcome.restarted && (await quietServer(team)) !== 0) {
          // Something is running, or Paseo cannot say: the restart would end a turn (or may). It is not done; the team is recovered below
          // without it, and the next run, after the cooldown, looks again.
        } else if (deps.restartServer && !outcome.restarted) {
          await deps.warn?.(team, 'The opencode server holds an old definition of a Paseo tool and is about to be restarted once. No turn is running; the always-on teams are reopened after it.');
          // A turn may have started while the user was being told: look once more, right before the command, and put the restart off if one did (or if Paseo cannot say).
          const again = await deps.running?.();
          if (again !== 0) {
            deps.log(`always-on ${team.team}: ${again === undefined ? 'Paseo cannot say whether a turn is running' : `${again} agent(s) became active while the user was told`}; the opencode server is not restarted now`);
          } else {
            deps.log(`always-on ${team.team}: the Paseo tool bridge could not connect to OpenCode; restarting the opencode server once`);
            outcome.restarted = true;
            force = true;
            forcedBy = 'the opencode server was restarted for another team';
            outcome.beforeRestart = [...outcome.healthy, ...outcome.repaired, ...outcome.failed];
            memory.set(RESTART_KEY, deps.now());
            const up = await deps.restartServer();
            deps.log(`always-on ${team.team}: opencode server ${up ? 'restarted, retrying the reopen' : 'did not come back; retrying anyway'}`);
            attached = await reopen();
          }
        }
        if (attached.bridge) {
          deps.log(`always-on ${team.team}: the bridge still fails; falling back to team attach --recover (archives the orchestrator record and imports the session again)`);
          attached = await reopen(true);
        }
      }
      // The plugin writes the record when the session opens: wait for one from this repair.
      let verified = false;
      const deadline = deps.now() + limits.toolsWaitMs;
      for (;;) {
        if (hasTools(team, began)) { verified = true; break; }
        if (deps.now() >= deadline) break;
        await deps.sleep(Math.min(limits.pollMs, Math.max(0, deadline - deps.now())));
      }
      if (attached.ok && verified) {
        memory.set(team.team, undefined);
        outcome.repaired.push(team.team);
        deps.log(`always-on ${team.team}: back, team tools verified`);
      } else {
        memory.set(team.team, deps.now());
        outcome.failed.push(team.team);
        deps.log(`always-on ${team.team}: ${verified ? 'attach reported a failed check' : 'the team tools did not show up'}; tried again no sooner than ${Math.round(limits.cooldownMs / 60_000)} min from now`);
      }
    } finally {
      release();
    }
  }
  return outcome;
}
