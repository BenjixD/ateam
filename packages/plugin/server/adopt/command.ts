// What `agent-teams team adopt|attach|activate|migrate` do for the CLI: run the step, and say what happened (exit code and text).
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { legacyTeamsDir, safeMessage, teamsDir } from '../shared';
import { TeamStore } from '../team/store';
import { activate, unbind } from './activate';
import { adoptTeam, type AdoptOutcome } from './adopt';
import { attachTeam, type AttachOutcome } from './attach';
import { migrateTeams, type MigrateResult } from './migrate';
import { connectPaseo } from './paseo';
import { readSession } from './session';
import { SESSION_ID } from './ids';
import type { Check } from './verify';

export interface CliResult {
  code: number;
  out?: string;
  err?: string;
  /** What `--json` prints instead of `out`. */
  json?: unknown;
}

export interface CommandContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  url: string;
  /** The file to run for the detached helper: this bundle. Absent: no helper is started. */
  bundle?: string;
}

/** The store of `~/.agent-teams/teams`. */
export const adoptStore = (env: NodeJS.ProcessEnv = process.env) => new TeamStore(teamsDir(env));

/** Starts `team activate` detached, so it outlives the turn that asked for it; it logs to `<team folder>/activate.log`. */
export function spawnActivation(ctx: CommandContext, teamId: string, options: { sendRequest: boolean; unbind?: boolean }): void {
  if (!ctx.bundle) return;
  const folder = adoptStore(ctx.env).folder(teamId);
  mkdirSync(folder, { recursive: true });
  const log = openSync(join(folder, 'activate.log'), 'a');
  try {
    spawn(process.execPath, [ctx.bundle, 'team', options.unbind ? 'unbind' : 'activate', teamId, '--url', ctx.url, ...(options.sendRequest || options.unbind ? [] : ['--no-request'])], {
      detached: true, stdio: ['ignore', log, log], env: ctx.env,
    }).unref();
  } finally {
    closeSync(log);
  }
}

const failedChecks = (checks: Check[]) => checks.filter(c => !c.ok).map(c => `  - ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
const notChecked = (checks: Check[]) => checks.filter(c => c.notChecked).map(c => `  - ${c.name}: ${c.notChecked}`);

export function describeAdopt(outcome: AdoptOutcome): string {
  if (outcome.status === 'move-needed') {
    return [
      `team: ${outcome.teamId}`,
      `folder: ${outcome.directory}`,
      `Team ${outcome.teamId} is prepared. Two things are left:`,
      `1. In this turn, call the opencode session.move tool with directory "${outcome.directory}" (in execute: \`await tools.opencode.session.move({ directory: ${JSON.stringify(outcome.directory)} })\`) and do nothing that depends on the new folder in that call. The move takes effect when this turn ends.`,
      '2. End this turn with one short line to the user. In your next turn run `agent-teams team adopt` again, with no arguments: it continues from here.',
      '',
    ].join('\n');
  }
  const failed = failedChecks(outcome.checks);
  return [
    outcome.status === 'adopted'
      ? `Adopted: this session is the orchestrator of team ${outcome.teamId} (agent ${outcome.agentId}, folder ${outcome.directory}).`
      : `Already adopted: this session is the orchestrator of team ${outcome.teamId} (agent ${outcome.agentId}, folder ${outcome.directory}).`,
    failed.length ? `These checks failed, run \`agent-teams team attach\` to repair:\n${failed.join('\n')}` : 'The checks the CLI can make passed.',
    ...(notChecked(outcome.checks).length ? [`Not checked:\n${notChecked(outcome.checks).join('\n')}`] : []),
    outcome.activation === 'scheduled'
      ? 'End your turn now and run nothing else. A helper reopens this session once it is idle (a few seconds) and sends you the request; the orchestrator tools arrive with it. If they do not, reopen the session or run `agent-teams team attach`.'
      : 'Nothing more to do.',
    '',
  ].join('\n');
}

export function describeAttach(outcome: AttachOutcome): string {
  const lines = [`Team ${outcome.teamId}: ${outcome.action === 'none' ? 'nothing needed doing' : outcome.action.replace('-', ' ')}${outcome.agentId ? ` (agent ${outcome.agentId})` : ''}.`];
  for (const check of outcome.checks) lines.push(check.notChecked ? `  n/a  ${check.name}: NOT CHECKED, ${check.notChecked}` : `  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}${check.ok || !check.detail ? '' : `: ${check.detail}`}`);
  if (outcome.action === 'reload-scheduled') lines.push('The session is busy: a helper reopens it when it is idle. Run attach again afterwards to confirm.');
  if (outcome.action === 'reloaded' || outcome.action === 'restored' || outcome.action === 'imported') lines.push('The orchestrator tools should be there on the next message; the CLI cannot confirm it.');
  return lines.join('\n') + '\n';
}

export function describeMigrate(results: MigrateResult[]): string {
  if (!results.length) return 'No teams to migrate.\n';
  const verb = { copied: 'copied', exists: 'already in ~/.agent-teams/teams, left alone', missing: 'not found in the old folder', 'would-copy': 'would be copied', unsafe: 'refused' } as const;
  return results.map(r => `${r.id}: ${verb[r.action]}${r.reason ? ` (${r.reason})` : ''}`).join('\n') + '\n';
}

const NO_SESSION = 'no opencode session: run this from the session that should become the orchestrator ($OPENCODE_SESSION_ID is set there), or pass --session <ses_...>.';

function sessionOf(session: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const id = session ?? env.OPENCODE_SESSION_ID;
  return id?.trim() || undefined;
}

export interface AdoptArgs { template?: string; task?: string; name?: string; dir?: string; allowDir?: boolean; session?: string }

export async function runAdopt(args: AdoptArgs, ctx: CommandContext): Promise<CliResult> {
  const sessionId = sessionOf(args.session, ctx.env);
  if (!sessionId) return { code: 2, err: `${NO_SESSION}\n` };
  if (!SESSION_ID.test(sessionId)) return { code: 2, err: `"${sessionId}" is not an opencode session id (ses_...)\n` };
  try {
    const outcome = await adoptTeam({
      readSession, connect: () => connectPaseo(ctx.url), store: adoptStore(ctx.env),
      scheduleActivation: teamId => spawnActivation(ctx, teamId, { sendRequest: true }),
    }, { sessionId, template: args.template, task: args.task, name: args.name, dir: args.dir, allowDir: args.allowDir, cwd: ctx.cwd, env: ctx.env });
    const failed = outcome.status !== 'move-needed' && outcome.checks.some(c => !c.ok);
    return { code: outcome.status === 'move-needed' ? 3 : failed ? 1 : 0, out: describeAdopt(outcome), json: outcome };
  } catch (error) {
    return { code: 1, err: `${safeMessage(error)}\n` };
  }
}

export async function runAttach(args: { team?: string; session?: string }, ctx: CommandContext): Promise<CliResult> {
  const sessionId = sessionOf(args.session, ctx.env);
  if (!sessionId && !args.team) return { code: 2, err: `${NO_SESSION}\n` };
  try {
    const outcome = await attachTeam({
      readSession, connect: () => connectPaseo(ctx.url), store: adoptStore(ctx.env),
      scheduleActivation: (teamId, options) => spawnActivation(ctx, teamId, options),
    }, { sessionId: args.team ? undefined : sessionId, teamId: args.team });
    return { code: outcome.ok ? 0 : 1, out: describeAttach(outcome), json: outcome };
  } catch (error) {
    return { code: 1, err: `${safeMessage(error)}\n` };
  }
}

/** The detached helper (`team activate <id>`): waits for idle, reloads, sends the request. Quiet; its log is activate.log. */
export async function runActivate(args: { team?: string; sendRequest: boolean }, ctx: CommandContext): Promise<CliResult> {
  if (!args.team) return { code: 2, err: 'Usage: agent-teams team activate <team id> [--no-request]\n' };
  const paseo = await connectPaseo(ctx.url);
  try {
    const result = await activate({ store: adoptStore(ctx.env), paseo, teamId: args.team, sendRequest: args.sendRequest, log: m => process.stdout.write(`${new Date().toISOString()} ${m}\n`) });
    process.stdout.write(`${new Date().toISOString()} ${result}\n`);
    return { code: result === 'activated' ? 0 : 1 };
  } finally {
    await paseo.close();
  }
}

export function runMigrate(args: { team?: string; all?: boolean; dryRun?: boolean }, ctx: CommandContext): CliResult {
  if (!args.team && !args.all) return { code: 2, err: 'Usage: agent-teams team migrate <team id> | --all [--dry-run]\n' };
  const results = migrateTeams({ from: legacyTeamsDir(ctx.env), to: teamsDir(ctx.env), ids: args.team ? [args.team] : undefined, dryRun: args.dryRun });
  return { code: results.some(r => r.action === 'missing' || r.action === 'unsafe') ? 1 : 0, out: describeMigrate(results), json: results };
}

/** The helper `team unbind <id>`: waits for the orchestrator's session to be idle, then archives its agent. */
export async function runUnbind(args: { team?: string }, ctx: CommandContext): Promise<CliResult> {
  if (!args.team) return { code: 2, err: 'Usage: agent-teams team unbind <team id>\n' };
  const paseo = await connectPaseo(ctx.url);
  try {
    const result = await unbind({ store: adoptStore(ctx.env), paseo, teamId: args.team, log: m => process.stdout.write(`${new Date().toISOString()} ${m}\n`) });
    process.stdout.write(`${new Date().toISOString()} ${result}\n`);
    return { code: result === 'unbound' || result === 'already' ? 0 : 1 };
  } finally {
    await paseo.close();
  }
}

/**
 * After `team end` closed everyone: an adopted team's orchestrator is the user's own session, so it is unbound (its agent archived).
 * From that session's own turn a helper does it once the turn is over; from anywhere else it is done now. Returns a line to print.
 */
export async function unbindAfterEnd(project: string, ctx: CommandContext): Promise<string | undefined> {
  const store = adoptStore(ctx.env);
  const team = store.get(project) ?? store.list().find(t => t.name === project);
  const orchestrator = (team as { orchestrator?: { sessionId: string } } | undefined)?.orchestrator;
  if (!team || !orchestrator) return undefined;
  if (ctx.env.OPENCODE_SESSION_ID === orchestrator.sessionId) {
    if (!ctx.bundle) return undefined;
    spawnActivation(ctx, team.id, { sendRequest: false, unbind: true });
    return 'This session is the orchestrator: it is unbound from Paseo when this turn is over, and is a plain session again (the folder and history stay). Say so and end your turn.';
  }
  const paseo = await connectPaseo(ctx.url);
  try {
    const result = await unbind({ store, paseo, teamId: team.id });
    return result === 'unbound' ? 'The orchestrator session is unbound from Paseo: a plain session again (the folder and history stay).' : result === 'already' ? undefined : 'The orchestrator session is busy, so it is still bound: run `agent-teams team unbind` when it is idle.';
  } finally {
    await paseo.close();
  }
}
