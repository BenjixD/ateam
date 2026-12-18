// A plugin reload strips the team tools from the session of every orchestrator that was open: the plugin hands Paseo the tools when a session
// opens, and a reload is not an open. The record of the tools it gave (`orchestrator-tools.json`) still says they are there, so nothing
// noticed, and the user's next message was answered by an orchestrator that "lost its team tools" and ran `team attach` itself: a model turn
// on a session reloaded cold ($1.69 once). Here, when the plugin loads, the always-on orchestrators' records are set aside (they are not true
// any more) and the watchdog's repair (`paseo agent reload`, then `team attach`, then the tools checked) runs for them, with no model turn.
// What this pass cannot repair is left as the autostart job finds it: no record, so it is retried (with the watchdog's cooldown).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { runCommand, type Exec } from '../autostart/exec';
import { fileLogger, logFile } from '../autostart/log';
import { alwaysOnTeams, fileMemory, TOOLS_FILE, watchAlwaysOn, WATCH_LIMITS, type AlwaysOnTeam, type AttachResult, type Memory, type WatchOutcome } from '../autostart/watchdog';
import { sleep } from '../shared';

/** Long enough for the reload that loaded the plugin to finish: reopening a session while the daemon is still swapping plugins would be lost. */
export const REPAIR_AFTER_LOAD_MS = 20_000;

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
  readTools?: Parameters<typeof watchAlwaysOn>[0]['readTools'];
}

export interface RepairOutcome extends Partial<WatchOutcome> {
  /** The teams whose tools record was set aside. */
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

/** The CLI bundle of this checkout (`dist/agent-teams.mjs`): `$AGENT_TEAMS_BUNDLE`, the one next to this file, or the one the installed `agent-teams` runs. */
export function cliBundle(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | undefined {
  const candidates = [env.AGENT_TEAMS_BUNDLE];
  try {
    candidates.push(new URL('../../dist/agent-teams.mjs', import.meta.url).pathname);
  } catch {
    // a loader without import.meta.url: the environment says where it is
  }
  try {
    // `agent install` writes ~/.local/bin/agent-teams: `exec node "<this checkout>/dist/agent-teams.mjs" "$@"`.
    const wrapper = readFileSync(join(homedir(), '.local', 'bin', 'agent-teams'), 'utf8');
    candidates.push(/exec node "([^"]+agent-teams\.mjs)"/.exec(wrapper)?.[1]);
  } catch {
    // not installed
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

/** Sets the record of the tools aside for each team (paused ones are left exactly as they are). Returns the teams it did it for. */
export function setAsideToolRecords(teams: AlwaysOnTeam[]): string[] {
  const done: string[] = [];
  for (const team of teams) {
    if (team.paused) continue;
    try {
      rmSync(join(team.folder, TOOLS_FILE), { force: true });
      done.push(team.team);
    } catch {
      // a record that cannot be removed is still there for the watchdog to read; the repair below runs anyway
    }
  }
  return done;
}

/** Run once after the plugin loads. Never throws. */
export async function repairAfterLoad(deps: RepairDeps = {}): Promise<RepairOutcome> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? fileLogger(logFile(env));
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
    const invalidated = setAsideToolRecords(teams);
    log(`plugin loaded: the team tools of ${invalidated.length} always-on orchestrator(s) are gone with the reload; reopening them (no model turn)`);
    const outcome = await watchAlwaysOn({
      exec, sleep: deps.sleep ?? sleep, now: deps.now ?? Date.now, log, paseo, attach,
      memory: deps.memory ?? fileMemory(env),
      ...(deps.readTools ? { readTools: deps.readTools } : {}),
    }, teams, { force: false });
    log(`plugin loaded: always-on orchestrators: ${outcome.repaired.length} reopened with their tools verified, ${outcome.failed.length} not (the autostart job retries those)`);
    return { invalidated, ...outcome };
  } catch (error) {
    log(`plugin loaded: reopening the always-on orchestrators failed: ${(error as Error).message}`);
    return { invalidated: [], skipped: (error as Error).message };
  }
}
