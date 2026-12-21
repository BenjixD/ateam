// The `autostart` command of the CLI: install | uninstall | status for people, `run` for the launchd job.
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { sleep } from '../shared';
import { repairClaim } from '../reload/claim';
import { runCommand, type Exec } from './exec';
import { describeStatus, installAutostart, statusAutostart, uninstallAutostart, type InstallEnv } from './install';
import { collectEvidence } from './evidence';
import { fileLogger, logFile } from './log';
import { httpAnswers, liveOrchestrators, runAutostart } from './run';
import { alwaysOnTeams, fileMemory, WATCH_LIMITS, type AlwaysOnTeam, type AttachResult } from './watchdog';
import { Teller } from '../inbox/tell';

export interface CommandContext {
  env: NodeJS.ProcessEnv;
  /** The CLI bundle this process runs (dist/agent-teams.mjs). */
  bundle: string;
  exec?: Exec;
  platform?: NodeJS.Platform;
  uid?: number;
  /** Where the plist goes; default ~/Library/LaunchAgents. */
  dir?: string;
  home?: string;
  answers?: (url: string, ms: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  /** Tells the user the watchdog is about to restart the opencode server (default: an inbox entry and a notification). */
  warn?: (team: AlwaysOnTeam, text: string) => Promise<void>;
}

export interface CommandResult {
  code: number;
  out?: string;
  err?: string;
}

/** The first executable called `name` on PATH, as an absolute path. */
function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** `team attach <team> --json` of this same bundle, run as a child so its own Paseo connection and timeouts stay its own. */
function attachVia(exec: Exec, node: string, bundle: string, env: NodeJS.ProcessEnv): (team: string, options?: { recover?: boolean }) => Promise<AttachResult> {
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

export const ACTIONS = ['install', 'uninstall', 'status', 'run'] as const;
export type AutostartAction = (typeof ACTIONS)[number];

export async function runAutostartCommand(action: AutostartAction, options: { dryRun?: boolean; json?: boolean }, context: CommandContext): Promise<CommandResult> {
  const env = context.env;
  const exec = context.exec ?? runCommand;
  const answers = context.answers ?? httpAnswers;
  const paseo = env.AGENT_TEAMS_PASEO_BIN || which('paseo', env);
  const opencode = env.AGENT_TEAMS_OPENCODE_BIN || which('opencode', env);

  if (action === 'run') {
    const log = fileLogger(logFile(env));
    try {
      const outcome = await runAutostart({
        exec, answers, log, sleep: context.sleep ?? sleep,
        orchestrators: () => liveOrchestrators(env),
        alwaysOn: () => alwaysOnTeams(env),
        attach: attachVia(exec, which('node', env) ?? process.execPath, context.bundle, env),
        memory: fileMemory(env),
        claim: repairClaim(),
        warn: context.warn ?? (async (team, text) => { try { await new Teller().tell({ team: team.team, kind: 'watch', title: 'opencode is about to be restarted', text }); } catch { /* a warning must never stop the repair */ } }),
        evidence: target => collectEvidence({ exec }, target),
        paseo: paseo ?? 'paseo', opencode: opencode ?? 'opencode',
      });
      return { code: outcome.ok ? 0 : 1 };
    } catch (error) {
      log(`run done failed: ${(error as Error).message}`);
      return { code: 1, err: `autostart: ${(error as Error).message}\n` };
    }
  }

  // The node that runs the bundle: the one on PATH (a stable link such as /opt/homebrew/bin/node), not this process's own versioned path.
  const node = which('node', env) ?? process.execPath;
  const install: InstallEnv = { exec, domain: `gui/${context.uid ?? process.getuid?.() ?? 501}`, dir: context.dir, env, home: context.home, platform: context.platform };
  const program = { node, bundle: context.bundle, paseo, opencode };
  if (action === 'install') {
    const outcome = await installAutostart(install, { ...program, dryRun: options.dryRun });
    return { code: outcome.ok ? 0 : 1, ...(outcome.ok ? { out: outcome.lines.join('\n') + '\n' } : { err: `autostart: ${outcome.lines.join('\n')}\n` }) };
  }
  if (action === 'uninstall') {
    const outcome = await uninstallAutostart(install, { dryRun: options.dryRun });
    return { code: outcome.ok ? 0 : 1, ...(outcome.ok ? { out: outcome.lines.join('\n') + '\n' } : { err: `autostart: ${outcome.lines.join('\n')}\n` }) };
  }
  const status = await statusAutostart(install, program, { paseo, opencode, answers });
  return { code: 0, out: options.json ? JSON.stringify(status) + '\n' : describeStatus(status) };
}
