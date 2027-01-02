// What `ateam team adopt|attach|activate|migrate` do for the CLI: run the step, and say what happened (exit code and text).
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { legacyTeamsDir, safeMessage, teamsDir } from '../shared';
import { TeamStore } from '../team/store';
import { activate, unbind } from './activate';
import { adoptTeam, type AdoptOutcome } from './adopt';
import { describeSuperseded } from './superseded';
import { attachTeam, type AttachInput, type AttachOutcome } from './attach';
import { lockHeld } from './lock';
import { migrateTeams, type MigrateResult } from './migrate';
import { connectPaseo } from './paseo';
import { proceed } from './proceed';
import { rehomeTeam, type RehomeOutcome } from './rehome';
import { readSession } from './session';
import { readToolsRecord } from '../autostart/watchdog';
import { daemonLogFile, lastBridgeFailure } from '../team/bridgeLog';
import { SESSION_ID, teamIdForSession } from './ids';
import type { Check } from './verify';

export interface CliResult {
  code: number;
  out?: string;
  err?: string;
  /** What `--json` prints instead of `out`. */
  json?: unknown;
}

interface CommandContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  url: string;
  /** The file to run for the detached helper: this bundle. Absent: no helper is started. */
  bundle?: string;
}

const adoptStore = (env: NodeJS.ProcessEnv = process.env) => new TeamStore(teamsDir(env));

/** Starts `team activate` detached, so it outlives the turn that asked for it; it logs to `<team folder>/activate.log`. */
function spawnActivation(ctx: CommandContext, teamId: string, options: { sendRequest: boolean; unbind?: boolean; proceed?: boolean }): boolean {
  if (!ctx.bundle) return false;
  const folder = adoptStore(ctx.env).folder(teamId);
  mkdirSync(folder, { recursive: true });
  const log = openSync(join(folder, 'activate.log'), 'a');
  try {
    spawn(process.execPath, [ctx.bundle, 'team', options.proceed ? 'proceed' : options.unbind ? 'unbind' : 'activate', teamId, '--url', ctx.url, ...(options.sendRequest || options.unbind || options.proceed ? [] : ['--no-request'])], {
      detached: true, stdio: ['ignore', log, log], env: ctx.env,
    }).unref();
  } finally {
    closeSync(log);
  }
  return true;
}

const failedChecks = (checks: Check[]) => checks.filter(c => !c.ok).map(c => `  - ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
const notChecked = (checks: Check[]) => checks.filter(c => c.notChecked).map(c => `  - ${c.name}: ${c.notChecked}`);

export function describeAdopt(outcome: AdoptOutcome, options: { helper?: boolean } = {}): string {
  if (outcome.status === 'move-needed' && options.helper) {
    return [
      `team: ${outcome.teamId}`,
      `folder: ${outcome.directory}`,
      `Team ${outcome.teamId} is prepared. One thing is left for you, and the rest happens by itself:`,
      `1. In this turn, call the opencode session.move tool with directory "${outcome.directory}" (in execute: \`await tools.opencode.session.move({ directory: ${JSON.stringify(outcome.directory)} })\`) and do nothing that depends on the new folder in that call. The move takes effect when this turn ends.`,
      '2. End this turn with one short line to the user, for example: "Moving into the team folder; the team continues by itself in a moment. If nothing happens in about a minute, say continue." Do not run `ateam team adopt` again unless the user says continue: a helper is already waiting for the move, imports the session and sends you the request, with no message from the user.',
      ...describeSuperseded(outcome.superseded ?? []),
      '',
    ].join('\n');
  }
  if (outcome.status === 'move-needed') {
    return [
      `team: ${outcome.teamId}`,
      `folder: ${outcome.directory}`,
      `Team ${outcome.teamId} is prepared. Two things are left:`,
      `1. In this turn, call the opencode session.move tool with directory "${outcome.directory}" (in execute: \`await tools.opencode.session.move({ directory: ${JSON.stringify(outcome.directory)} })\`) and do nothing that depends on the new folder in that call. The move takes effect when this turn ends.`,
      '2. End this turn with one short line to the user, saying that the team continues when they write next. In that next turn run `ateam team adopt` again, with no arguments: it continues from here.',
      ...describeSuperseded(outcome.superseded ?? []),
      '',
    ].join('\n');
  }
  const failed = failedChecks(outcome.checks);
  return [
    outcome.status === 'adopted'
      ? `Adopted: this session is the orchestrator of team ${outcome.teamId} (agent ${outcome.agentId}, folder ${outcome.directory}).`
      : `Already adopted: this session is the orchestrator of team ${outcome.teamId} (agent ${outcome.agentId}, folder ${outcome.directory}).`,
    failed.length ? `These checks failed, run \`ateam team attach\` to repair:\n${failed.join('\n')}` : 'The checks the CLI can make passed.',
    ...(notChecked(outcome.checks).length ? [`Not checked:\n${notChecked(outcome.checks).join('\n')}`] : []),
    ...describeSuperseded(outcome.superseded ?? []),
    outcome.activation === 'scheduled'
      ? 'End your turn now and run nothing else. A helper reopens this session once it is idle (a few seconds) and sends you the request; the orchestrator tools arrive with it. If they do not, reopen the session or run `ateam team attach`.'
      : 'Nothing more to do.',
    '',
  ].join('\n');
}

export function describeAttach(outcome: AttachOutcome): string {
  const lines = [`Team ${outcome.teamId}: ${outcome.action === 'none' ? 'nothing needed doing' : outcome.action.replace('-', ' ')}${outcome.agentId ? ` (agent ${outcome.agentId})` : ''}.`];
  for (const check of outcome.checks) lines.push(check.notChecked ? `  n/a  ${check.name}: NOT CHECKED, ${check.notChecked}` : `  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}${check.ok || !check.detail ? '' : `: ${check.detail}`}`);
  if (outcome.callerSessionId) lines.push(`Note: this command ran in session ${outcome.callerSessionId}, but the orchestrator of team ${outcome.teamId} is session ${outcome.sessionId}: the tools arrive THERE, not here. Open it with \`opencode -s ${outcome.sessionId}\` from the team's folder, or make this session the orchestrator with \`ateam team rehome ${outcome.teamId.slice(0, 8)}\`.`);
  lines.push(...describeSuperseded(outcome.superseded ?? []));
  if (outcome.action === 'reload-scheduled') lines.push('The session is busy: a helper reopens it when it is idle. Run attach again afterwards to confirm.');
  const bridge = outcome.checks.find(c => c.name.startsWith('the Paseo bridge'));
  if (bridge?.notChecked && (outcome.action === 'reloaded' || outcome.action === 'restored' || outcome.action === 'imported')) lines.push('The orchestrator tools should be there on the next message; this run could not confirm it.');
  return lines.join('\n') + '\n';
}

function describeMigrate(results: MigrateResult[]): string {
  if (!results.length) return 'No teams to migrate.\n';
  const verb = { copied: 'copied', exists: 'already in ~/.agent-teams/teams, left alone', missing: 'not found in the old folder', 'would-copy': 'would be copied', unsafe: 'refused' } as const;
  return results.map(r => `${r.id}: ${verb[r.action]}${r.reason ? ` (${r.reason})` : ''}`).join('\n') + '\n';
}

const NO_SESSION = 'no opencode session: run this from the session that should become the orchestrator ($OPENCODE_SESSION_ID is set there), or pass --session <ses_...>.';

function sessionOf(session: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const id = session ?? env.OPENCODE_SESSION_ID;
  return id?.trim() || undefined;
}

interface AdoptArgs { template?: string; task?: string; name?: string; dir?: string; allowDir?: boolean; session?: string }

export async function runAdopt(args: AdoptArgs, ctx: CommandContext): Promise<CliResult> {
  const sessionId = sessionOf(args.session, ctx.env);
  if (!sessionId) return { code: 2, err: `${NO_SESSION}\n` };
  if (!SESSION_ID.test(sessionId)) return { code: 2, err: `"${sessionId}" is not an opencode session id (ses_...)\n` };
  const store = adoptStore(ctx.env);
  const teamId = teamIdForSession(sessionId);
  // The helper from run 1 is waiting for the move or finishing the import: running the steps here as well would race it.
  if (ctx.bundle && lockHeld(store.folder(teamId))) {
    const out = `Team ${teamId}: a helper is already continuing the adoption (log: ${join(store.folder(teamId), 'activate.log')}). End your turn and run nothing else; if nothing has happened after a minute, run this again.\n`;
    return { code: 3, out, json: { status: 'in-progress', teamId } };
  }
  try {
    const outcome = await adoptTeam({
      readSession, connect: () => connectPaseo(ctx.url), store,
      scheduleActivation: id => { spawnActivation(ctx, id, { sendRequest: true }); },
    }, { sessionId, template: args.template, task: args.task, name: args.name, dir: args.dir, allowDir: args.allowDir, cwd: ctx.cwd, env: ctx.env });
    const failed = outcome.status !== 'move-needed' && outcome.checks.some(c => !c.ok);
    // Run 1: the helper waits for the move and does run 2 and the activation, so the user does not have to write again.
    const helper = outcome.status === 'move-needed' && spawnActivation(ctx, outcome.teamId, { sendRequest: true, proceed: true });
    return { code: outcome.status === 'move-needed' ? 3 : failed ? 1 : 0, out: describeAdopt(outcome, { helper }), json: outcome };
  } catch (error) {
    return { code: 1, err: `${safeMessage(error)}\n` };
  }
}

/**
 * What `team attach` is asked: a team id names the team (and `--session` must then be that team's session: a different one is refused,
 * never silently dropped); with no team id the session names it. A session that only comes from the environment, with a team id given,
 * is where the command happens to run: attach works on the team's own session and says so.
 */
export function attachInput(args: { team?: string; session?: string; recover?: boolean }, env: NodeJS.ProcessEnv): AttachInput {
  const asked = args.session?.trim() || undefined;
  const ambient = env.OPENCODE_SESSION_ID?.trim() || undefined;
  return {
    teamId: args.team,
    sessionId: asked ?? (args.team ? undefined : ambient),
    ...(args.team && !asked && ambient ? { callerSessionId: ambient } : {}),
    recover: args.recover,
  };
}

export function describeRehome(outcome: RehomeOutcome): string {
  if (outcome.status === 'move-needed') {
    return [
      `team: ${outcome.teamId}`,
      `folder: ${outcome.directory}`,
      `Session ${outcome.sessionId} has to be in the team's folder first (the orchestrator tools only bind there). Two things are left:`,
      `1. In this turn, call the opencode session.move tool with directory "${outcome.directory}" (in execute: \`await tools.opencode.session.move({ directory: ${JSON.stringify(outcome.directory)} })\`) and do nothing that depends on the new folder in that call. The move takes effect when this turn ends.`,
      `2. End this turn with one short line to the user, saying that the team moves here when they write next. In that next turn run \`ateam team rehome ${outcome.teamId.slice(0, 8)}\` again.`,
      '',
    ].join('\n');
  }
  const failed = failedChecks(outcome.checks);
  return [
    `Team ${outcome.teamId} now has session ${outcome.sessionId} as its orchestrator (agent ${outcome.agentId}, folder ${outcome.directory}).`,
    `Before: session ${outcome.previous.sessionId} (agent ${outcome.previous.agentId}), ${outcome.previous.archived ? 'unbound: it is a plain session again (its history stays)' : 'still bound'}.`,
    ...outcome.warnings.map(w => `Warning: ${w}`),
    ...describeSuperseded(outcome.superseded ?? []),
    failed.length ? `These checks failed, run \`ateam team attach ${outcome.teamId.slice(0, 8)}\` to repair:\n${failed.join('\n')}` : 'The checks the CLI can make passed.',
    ...(notChecked(outcome.checks).length ? [`Not checked:\n${notChecked(outcome.checks).join('\n')}`] : []),
    'End your turn now and run nothing else. A helper reopens this session once it is idle (a few seconds); the orchestrator tools arrive with it. If they do not, say so and run `ateam team attach`.',
    '',
  ].join('\n');
}

export async function runRehome(args: { team?: string; session?: string }, ctx: CommandContext): Promise<CliResult> {
  const sessionId = sessionOf(args.session, ctx.env);
  if (!args.team) return { code: 2, err: 'Usage: ateam team rehome <team id> [--session <ses_...>]  (run it in the session that should become the orchestrator)\n' };
  if (!sessionId) return { code: 2, err: `${NO_SESSION}\n` };
  if (!SESSION_ID.test(sessionId)) return { code: 2, err: `"${sessionId}" is not an opencode session id (ses_...)\n` };
  try {
    const outcome = await rehomeTeam({
      readSession, connect: () => connectPaseo(ctx.url), store: adoptStore(ctx.env),
      scheduleActivation: (teamId, options) => spawnActivation(ctx, teamId, options),
    }, { teamId: args.team, sessionId });
    return { code: outcome.status === 'move-needed' ? 3 : outcome.checks.some(c => !c.ok) ? 1 : 0, out: describeRehome(outcome), json: outcome };
  } catch (error) {
    return { code: 1, err: `${safeMessage(error)}\n` };
  }
}

export async function runAttach(args: { team?: string; session?: string; recover?: boolean }, ctx: CommandContext): Promise<CliResult> {
  const input = attachInput(args, ctx.env);
  if (!input.sessionId && !input.teamId) return { code: 2, err: `${NO_SESSION}\n` };
  if (input.sessionId && !SESSION_ID.test(input.sessionId)) return { code: 2, err: `"${input.sessionId}" is not an opencode session id (ses_...)\n` };
  try {
    const store = adoptStore(ctx.env);
    const outcome = await attachTeam({
      readSession, connect: () => connectPaseo(ctx.url), store,
      scheduleActivation: (teamId, options) => spawnActivation(ctx, teamId, options),
      readBridge: team => ({ record: readToolsRecord(store.folder(team.id)), failedAt: lastBridgeFailure(daemonLogFile(ctx.env)) }),
    }, input);
    return { code: outcome.ok ? 0 : 1, out: describeAttach(outcome), json: outcome };
  } catch (error) {
    return { code: 1, err: `${safeMessage(error)}\n` };
  }
}

/** The detached helper `team proceed <id>`, started by adopt run 1: waits for the session to move into the team's folder, imports it and activates it. */
export async function runProceed(args: { team?: string }, ctx: CommandContext): Promise<CliResult> {
  if (!args.team) return { code: 2, err: 'Usage: ateam team proceed <team id>\n' };
  const stamp = (m: string) => process.stdout.write(`${new Date().toISOString()} ${m}\n`);
  const result = await proceed({ store: adoptStore(ctx.env), readSession, connect: () => connectPaseo(ctx.url), teamId: args.team, env: ctx.env, log: stamp });
  stamp(result);
  return { code: result === 'adopted' || result === 'already-adopted' || result === 'busy' ? 0 : 1 };
}

/** The detached helper (`team activate <id>`): waits for idle, reloads, sends the request. Quiet; its log is activate.log. */
export async function runActivate(args: { team?: string; sendRequest: boolean }, ctx: CommandContext): Promise<CliResult> {
  if (!args.team) return { code: 2, err: 'Usage: ateam team activate <team id> [--no-request]\n' };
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
  if (!args.team && !args.all) return { code: 2, err: 'Usage: ateam team migrate <team id> | --all [--dry-run]\n' };
  const results = migrateTeams({ from: legacyTeamsDir(ctx.env), to: teamsDir(ctx.env), ids: args.team ? [args.team] : undefined, dryRun: args.dryRun });
  return { code: results.some(r => r.action === 'missing' || r.action === 'unsafe') ? 1 : 0, out: describeMigrate(results), json: results };
}

/** The helper `team unbind <id>`: waits for the orchestrator's session to be idle, then archives its agent. */
export async function runUnbind(args: { team?: string }, ctx: CommandContext): Promise<CliResult> {
  if (!args.team) return { code: 2, err: 'Usage: ateam team unbind <team id>\n' };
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
export async function unbindAfterEnd(teamName: string, ctx: CommandContext): Promise<string | undefined> {
  const store = adoptStore(ctx.env);
  const team = store.get(teamName) ?? store.list().find(t => t.name === teamName);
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
    return result === 'unbound' ? 'The orchestrator session is unbound from Paseo: a plain session again (the folder and history stay).' : result === 'already' ? undefined : 'The orchestrator session is busy, so it is still bound: run `ateam team unbind` when it is idle.';
  } finally {
    await paseo.close();
  }
}
