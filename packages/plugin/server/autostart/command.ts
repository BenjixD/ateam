// The `autostart` command of the CLI: install | uninstall | status for people, `run` for the launchd job.
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { runCommand, type Exec } from './exec';
import { describeStatus, installAutostart, statusAutostart, uninstallAutostart, type InstallEnv } from './install';
import { fileLogger, logFile } from './log';
import { httpAnswers, liveOrchestrators, runAutostart } from './run';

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
}

export interface CommandResult {
  code: number;
  out?: string;
  err?: string;
}

/** The first executable called `name` on PATH, as an absolute path. */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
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
        exec, answers, log, sleep: context.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
        orchestrators: () => liveOrchestrators(env),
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
