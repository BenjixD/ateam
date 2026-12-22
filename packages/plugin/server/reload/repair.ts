// A plugin reload strips the team tools from the session of every orchestrator that was open: the plugin hands Paseo the tools when a session
// opens, and a reload is not an open. The record of the tools it gave (`orchestrator-tools.json`) still says they are there, so nothing
// noticed, and the user's next message was answered by an orchestrator that "lost its team tools" and ran `team attach` itself: a model turn
// on a session reloaded cold ($1.69 once). Here, when the plugin loads, the always-on orchestrators whose record is older than that load are
// reopened by the watchdog's repair (`paseo agent reload`, then `team attach`, then the tools checked), with no model turn.
//
// Nothing is deleted up front. A record written after the load (a session that opened since) is true and is left alone: the repair reads
// the records through `staleBefore`, so only an older one counts as "no tools". Per team, one repair at a time: a lock file in the team's
// folder keeps a second pass (another plugin reload during a repair) from starting a second reopen; it waits its turn and looks again.
// The watchdog's own 120 s job is kept off the team meanwhile by the cooldown it already keeps: this pass sets it before it starts and the
// watchdog's own success clears it. What this pass cannot repair loses its stale record, so the job finds it without tools and retries.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { shimBundle } from '../agent/install';
import { runCommand, type Exec } from '../autostart/exec';
import { fileLogger, logFile } from '../autostart/log';
import { alwaysOnTeams, fileMemory, readToolsRecord, TOOLS_FILE, watchAlwaysOn, WATCH_LIMITS, type AlwaysOnTeam, type AttachResult, type Memory, type ToolsRecord, type WatchOutcome } from '../autostart/watchdog';
import { sleep } from '../shared';
import { REPAIR_LOCK, repairClaim } from './claim';

/** Long enough for the reload that loaded the plugin to finish: reopening a session while the daemon is still swapping plugins would be lost. */
export const REPAIR_AFTER_LOAD_MS = 20_000;
/** How long this pass waits for another one's repair of a team (the job's, or an earlier reload's) before it leaves the team to the job. */
const REPAIR_WAIT_MS = REPAIR_LOCK.maxAgeMs;

export interface RepairDeps {
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /** The always-on teams to look after. Default: the live ones on this machine. */
  teams?: () => AlwaysOnTeam[];
  paseo?: string;
  /** Where a program is (default: `findProgram`) and the CLI bundle (default: `cliBundle`). */
  locate?: (name: string, env: NodeJS.ProcessEnv) => string | undefined;
  bundle?: () => string | undefined;
  /** `team attach` for a team. Default: the CLI of this checkout. */
  attach?: (team: string, options?: { recover?: boolean }) => Promise<AttachResult>;
  memory?: Memory;
  /** When the plugin loaded (default: when this runs). Records older than this are the ones the reload made untrue. */
  loadedAt?: number;
  /** The per-team claim (default: the lock file shared with the autostart job, waited for). */
  claim?: Parameters<typeof watchAlwaysOn>[0]['claim'];
  readTools?: Parameters<typeof watchAlwaysOn>[0]['readTools'];
}

interface RepairOutcome extends Partial<WatchOutcome> {
  /** The teams that were not repaired and whose stale tools record was removed, so the autostart job finds them without tools. */
  invalidated: string[];
  skipped?: string;
}

const PROGRAM_PLACES = (home: string) => ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, '.opencode', 'bin')];

/** `name` on PATH, or in the usual places: the daemon may not have the shell's PATH. */
export function findProgram(name: string, env: NodeJS.ProcessEnv, home: string = homedir(), exists: (file: string) => boolean = existsSync): string | undefined {
  const explicit = env[`AGENT_TEAMS_${name.toUpperCase()}_BIN`];
  if (explicit && exists(explicit)) return explicit;
  for (const dir of [...(env.PATH ?? '').split(delimiter).filter(Boolean), ...PROGRAM_PLACES(home)]) {
    const file = join(dir, name);
    if (exists(file)) return file;
  }
  return undefined;
}

/** The CLI bundle of this checkout (`dist/agent-teams.mjs`): `$AGENT_TEAMS_BUNDLE`, the one next to this file, or the one the installed `ateam` (or `agent-teams`) runs. */
export function cliBundle(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | undefined {
  const candidates = [env.AGENT_TEAMS_BUNDLE];
  try {
    candidates.push(new URL('../../dist/agent-teams.mjs', import.meta.url).pathname);
  } catch {
    // a loader without import.meta.url: the environment says where it is
  }
  for (const name of ['ateam', 'agent-teams']) {
    try {
      // `agent install` writes ~/.local/bin/ateam and ~/.local/bin/agent-teams: `exec node "<this checkout>/dist/agent-teams.mjs" "$@"`.
      const wrapper = readFileSync(join(homedir(), '.local', 'bin', name), 'utf8');
      candidates.push(shimBundle(wrapper));
    } catch {
      // not installed
    }
  }
  return candidates.find((file): file is string => Boolean(file) && exists(file!));
}

/** `team attach <team> --json` of the CLI, run as a child (as the autostart job does): its own Paseo connection and its own timeout. */
export function attachWith(exec: Exec, node: string, bundle: string, env: NodeJS.ProcessEnv): NonNullable<RepairDeps['attach']> {
  return async (team, options) => {
    const result = await exec(node, [bundle, 'team', 'attach', team, ...(options?.recover ? ['--recover'] : []), '--json'], { timeoutMs: WATCH_LIMITS.attachMs, env });
    if (result.timedOut) return { ok: false, detail: 'timed out' };
    let failed = '';
    try {
      const checks = (JSON.parse(result.stdout) as { checks?: Array<{ name: string; ok: boolean }> }).checks ?? [];
      failed = checks.filter(c => !c.ok).map(c => c.name).join('; ');
    } catch {
      // the text below says what there is
    }
    const text = (result.stderr || result.stdout).split('\n').map(l => l.trim()).find(Boolean) ?? '';
    return { ok: result.code === 0, detail: result.code === 0 ? 'checks passed' : (failed ? `failed checks: ${failed}` : text).slice(0, 600) || `exit ${result.code}` };
  };
}

/** Whether the record says the team has its tools: one older than `loadedAt` was written before the reload and is not true any more. */
export function currentRecord(read: (folder: string) => ToolsRecord | undefined, loadedAt: number): (folder: string) => ToolsRecord | undefined {
  return folder => {
    const record = read(folder);
    return record && Date.parse(record.at) >= loadedAt ? record : undefined;
  };
}

/** Removes the record of the tools when it is older than `loadedAt` (a repair that failed: the job then finds the team without tools). A newer one stays. */
export function dropStaleRecord(folder: string, loadedAt: number, read: (folder: string) => ToolsRecord | undefined = readToolsRecord): boolean {
  const record = read(folder);
  if (!record || Date.parse(record.at) >= loadedAt) return false;
  try {
    rmSync(join(folder, TOOLS_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Run once after the plugin loads (`loadedAt`: when it did). Never throws. Nothing is deleted up front: the repair reads the records as
 * "no tools" when they are older than the load, so a record written since (a session that opened) is true and is respected. Each team is
 * claimed first (see claim.ts), so the autostart job and a second reload cannot reopen it at the same time.
 */
export async function repairAfterLoad(deps: RepairDeps = {}): Promise<RepairOutcome> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? fileLogger(logFile(env));
  const now = deps.now ?? Date.now;
  const loadedAt = deps.loadedAt ?? now();
  try {
    const teams = (deps.teams ?? (() => alwaysOnTeams(env)))().filter(team => !team.paused);
    if (!teams.length) return { invalidated: [] };
    const exec = deps.exec ?? runCommand;
    const locate = deps.locate ?? ((name: string, e: NodeJS.ProcessEnv) => findProgram(name, e));
    const paseo = deps.paseo ?? locate('paseo', env);
    const bundle = (deps.bundle ?? (() => cliBundle(env)))();
    const attach = deps.attach ?? (bundle ? attachWith(exec, locate('node', env) ?? process.execPath, bundle, env) : undefined);
    if (!paseo || !attach) {
      const why = !paseo ? 'paseo was not found' : 'the agent-teams CLI (dist/agent-teams.mjs) was not found';
      log(`plugin loaded: always-on orchestrators not reopened: ${why}; the autostart job will`);
      return { invalidated: [], skipped: why };
    }
    const sleepFor = deps.sleep ?? sleep;
    const read = deps.readTools ?? readToolsRecord;
    log(`plugin loaded: the team tools of the always-on orchestrator(s) older than this load are gone with the reload; reopening them (no model turn)`);
    const outcome = await watchAlwaysOn({
      exec, sleep: sleepFor, now, log, paseo, attach,
      memory: deps.memory ?? fileMemory(env),
      readTools: currentRecord(read, loadedAt),
      claim: deps.claim ?? repairClaim({ waitMs: REPAIR_WAIT_MS, now, sleep: sleepFor }),
    }, teams, { force: false });
    const invalidated = teams.filter(team => outcome.failed.includes(team.team) && dropStaleRecord(team.folder, loadedAt, read)).map(team => team.team);
    log(`plugin loaded: always-on orchestrators: ${outcome.repaired.length} reopened with their tools verified, ${outcome.failed.length} not (the autostart job retries those)`);
    return { invalidated, ...outcome };
  } catch (error) {
    log(`plugin loaded: reopening the always-on orchestrators failed: ${(error as Error).message}`);
    return { invalidated: [], skipped: (error as Error).message };
  }
}
