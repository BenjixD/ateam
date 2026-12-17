// The watchdog part of the autostart job: an always-on team's orchestrator that is closed, errored, gone or without its team tools is
// reopened (`paseo agent reload`, then `team attach`) and the tools are checked afterwards. A healthy one costs one `paseo agent
// inspect` and one file read: no turn, no reload. Normal teams never come through here.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentTeamsHome, legacyTeamsDir, teamsDir } from '../shared';
import { TeamStore } from '../team/store';
import type { Exec } from './exec';

export interface AlwaysOnTeam {
  team: string;
  agentId: string;
  /** The team's folder: where the plugin leaves the record of the tools it gave the orchestrator. */
  folder: string;
}

/** What the plugin writes in the team's folder every time the orchestrator's session opens: the tools it handed to Paseo then. */
export const TOOLS_FILE = 'orchestrator-tools.json';
/** A tool every orchestrator is given, so a record without it is not the team's tools. */
export const TEAM_TOOL = 'task_send';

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

/**
 * The live teams flagged always-on, with their orchestrators. Until the `alwaysOn` field and its helper land (G7 phase 1, item 1)
 * this reads the flag from the team record itself; the call site does not change when that helper replaces this.
 */
export function alwaysOnTeams(env: NodeJS.ProcessEnv = process.env): AlwaysOnTeam[] {
  const store = new TeamStore(teamsDir(env), legacyTeamsDir(env));
  const out: AlwaysOnTeam[] = [];
  for (const team of store.list()) {
    if (team.endedAt) continue;
    const flagged = (team as { alwaysOn?: unknown; charter?: { alwaysOn?: unknown } });
    if (flagged.alwaysOn !== true && flagged.charter?.alwaysOn !== true) continue;
    const agentId = team.orchestrator?.agentId ?? team.members.find(m => m.label === 'orchestrator')?.agentId;
    if (agentId) out.push({ team: team.id, agentId, folder: store.folder(team.id) });
  }
  return out;
}

export type AgentState = 'idle' | 'running' | 'closed' | 'error' | 'archived' | 'missing' | 'unknown';

/** What Paseo says about the agent. Only a clear answer counts: a timeout or an unreadable one is `unknown`, and unknown repairs nothing. */
export async function agentState(exec: Exec, paseo: string, agentId: string, timeoutMs: number): Promise<AgentState> {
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

export interface AttachResult {
  ok: boolean;
  detail: string;
}

export interface WatchLimits {
  inspectMs: number;
  reloadMs: number;
  attachMs: number;
  /** How long to wait for the tools record after the reopen. */
  toolsWaitMs: number;
  pollMs: number;
  /** After a repair that did not verify, the same team is not repaired again for this long (a loop of reloads helps nobody). */
  cooldownMs: number;
}

export const WATCH_LIMITS: WatchLimits = { inspectMs: 30_000, reloadMs: 60_000, attachMs: 150_000, toolsWaitMs: 30_000, pollMs: 1_000, cooldownMs: 10 * 60_000 };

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
  /** `team attach` for the team: rebinds the orchestrator and runs its checks. */
  attach: (team: string) => Promise<AttachResult>;
  readTools?: (folder: string) => ToolsRecord | undefined;
  memory?: Memory;
  limits?: Partial<WatchLimits>;
}

export interface WatchOutcome {
  /** Healthy and left alone. */
  healthy: string[];
  /** Reopened, with the team tools checked. */
  repaired: string[];
  /** Not repaired, or repaired without the tools showing up. */
  failed: string[];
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
  const outcome: WatchOutcome = { healthy: [], repaired: [], failed: [] };

  const hasTools = (team: AlwaysOnTeam, since?: number): boolean => {
    const record = readTools(team.folder);
    if (!record || record.agentId !== team.agentId || !record.tools.includes(TEAM_TOOL)) return false;
    return since === undefined || Date.parse(record.at) >= since;
  };

  for (const team of teams) {
    const state = await agentState(deps.exec, deps.paseo, team.agentId, limits.inspectMs);
    if (state === 'unknown') {
      deps.log(`always-on ${team.team}: Paseo's answer about ${team.agentId} could not be read; left alone`);
      outcome.failed.push(team.team);
      continue;
    }
    const down = state === 'closed' || state === 'error' || state === 'archived' || state === 'missing';
    const toolless = !down && !hasTools(team);
    if (!options.force && !down && !toolless) {
      outcome.healthy.push(team.team);
      continue;
    }
    const why = options.force ? 'Paseo or opencode was started' : down ? `the orchestrator is ${state}` : 'no record that it has the team tools';
    const lastFailure = memory.get(team.team);
    if (!options.force && lastFailure !== undefined && deps.now() - lastFailure < limits.cooldownMs) {
      deps.log(`always-on ${team.team}: ${why}, but the last repair did not verify ${Math.round((deps.now() - lastFailure) / 1000)}s ago; waiting`);
      outcome.failed.push(team.team);
      continue;
    }

    const began = deps.now();
    deps.log(`always-on ${team.team}: ${why}; reopening ${team.agentId} (paseo agent reload, then team attach)`);
    const reload = await deps.exec(deps.paseo, ['agent', 'reload', team.agentId], { timeoutMs: limits.reloadMs });
    if (reload.code !== 0) deps.log(`always-on ${team.team}: reload ${reload.timedOut ? 'timed out' : `failed (exit ${reload.code})`}: ${firstLine(reload.stderr || reload.stdout)}; team attach goes on`);
    const attached = await deps.attach(team.team);
    deps.log(`always-on ${team.team}: team attach ${attached.ok ? 'ok' : 'failed'}: ${attached.detail}`);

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
  }
  return outcome;
}
