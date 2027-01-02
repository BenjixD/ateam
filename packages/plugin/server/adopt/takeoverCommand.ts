// What `ateam team takeover` does for the CLI: run the step, and say what happened (exit code and text).
import { safeMessage } from '../shared';
import { adoptStore, type CliResult, type CommandContext, spawnActivation } from './command';
import { SESSION_ID } from './ids';
import { connectPaseo } from './paseo';
import { readSession } from './session';
import { liveTeamsHint } from './state';
import { teamIdForSession } from './ids';
import { memberLine, type TakeoverOutcome, type TakeoverPlan, autoTarget, takeoverTeam, teamForDirectory } from './takeover';

const NO_SESSION = 'no opencode session: run this from the session that should become the orchestrator ($OPENCODE_SESSION_ID is set there), or pass --session <ses_...>.';

const planLines = (plan: TakeoverPlan): string[] => [
  `Team ${plan.teamId} "${plan.name}" (folder ${plan.directory})`,
  `Old orchestrator: session ${plan.previous.sessionId}, agent ${plan.previous.agentId}, ${plan.previous.state}.`,
  plan.members.length ? 'Members:' : 'Members: none.',
  ...plan.members.map(memberLine),
  plan.openForOrchestrator.length ? `Open tasks addressed to the orchestrator: ${plan.openForOrchestrator.join(' ')}` : 'No open task is addressed to the orchestrator.',
];

const bringBack = (plan: TakeoverPlan): string[] => plan.members.filter(m => m.action !== 'none').map(m => `${m.action}("${m.label}")`);

export function describeTakeover(outcome: TakeoverOutcome, args: { team?: string } = {}): string {
  const short = (id: string) => id.slice(0, 8);
  if (outcome.status === 'refused') return [`Not taken over: ${outcome.reason}`, 'Nothing was changed. Tell the user that in one line and go on as a plain session: do not adopt or start a team.', ''].join('\n');
  if (outcome.status === 'move-needed') {
    return [
      `team: ${outcome.teamId}`,
      `folder: ${outcome.directory}`,
      `This folder belongs to the team "${short(outcome.teamId)}" that has no orchestrator session answering. Session ${outcome.sessionId} has to be in the team's folder first (the orchestrator tools only bind there); nothing was changed yet. Two things are left:`,
      `1. In this turn, call the opencode session.move tool with directory "${outcome.directory}" (in execute: \`await tools.opencode.session.move({ directory: ${JSON.stringify(outcome.directory)} })\`) and do nothing that depends on the new folder in that call. The move takes effect when this turn ends.`,
      `2. End this turn with one short line to the user, saying that the team moves here when they write next. In that next turn run \`ateam team adopt\` again (with the same arguments): this session is in the team's folder then, so it takes the team over.`,
      '',
    ].join('\n');
  }
  if (outcome.status === 'dry-run') {
    const bring = bringBack(outcome.plan);
    return [
      ...planLines(outcome.plan), '',
      'Dry run: nothing was changed. A real run would:',
      ...(outcome.moveNeeded ? [`  0. first ask this session to move into ${outcome.plan.directory} (run it again afterwards)`] : []),
      `  1. make session ${outcome.plan.sessionId} the orchestrator in team.json and archive the old orchestrator's agent (its history stays)`,
      '  2. leave PROJECT.md, goals, memory, the charter, consents and all tasks as they are (tasks are addressed by label)',
      `  3. hand the new orchestrator a note of the members above${bring.length ? `, telling it to call ${bring.join(', ')}` : ' (every member is alive or retired: nothing to bring back)'}`,
      ...(outcome.refusal ? ['', `A real run would be refused now: ${outcome.refusal}`] : []),
    ].join('\n') + '\n';
  }
  const bring = bringBack(outcome.plan);
  if (outcome.status === 'hand-over-resent') return [...planLines(outcome.plan), '', 'The hand-over had not been sent: a helper sends it once the session is idle. End your turn now and run nothing else.', ''].join('\n');
  return [
    `This folder is the project of the team "${outcome.plan.name}" (${outcome.plan.teamId}), whose orchestrator session was lost: no new team was made. Taken over: session ${outcome.rehome.sessionId} is now its orchestrator (agent ${outcome.rehome.agentId}).`,
    `Old orchestrator: session ${outcome.rehome.previous.sessionId} (agent ${outcome.rehome.previous.agentId}), ${outcome.rehome.previous.archived ? 'archived: a plain session again (its history stays)' : 'still bound'}.`,
    ...outcome.rehome.warnings.map(w => `Warning: ${w}`),
    'Members:', ...outcome.plan.members.map(memberLine),
    outcome.plan.openForOrchestrator.length ? `Open tasks addressed to the orchestrator: ${outcome.plan.openForOrchestrator.join(' ')}` : 'No open task is addressed to the orchestrator.',
    'Kept untouched: PROJECT.md, goals, memory, the charter, consents, tasks, worktrees and branches.',
    bring.length ? `The new orchestrator is told to call ${bring.join(', ')} (it reloads or replaces each on its worktree and branch, with its open tasks).` : 'Every member is alive or retired: nothing has to be brought back.',
    `Not carried over: the old orchestrator's conversation, and folder grants given in that session.`,
    'End your turn now and run nothing else. A helper reopens this session once it is idle (a few seconds) and sends it the hand-over; the orchestrator tools arrive with it. If they do not, run `ateam team attach`.',
    '',
  ].join('\n');
}

/**
 * The usual adopt path in the project folder of a team: nobody has to know a command. The team whose folder this session was opened in
 * is taken over instead of a new team being made, when its orchestrator session is lost; one that answers keeps the team.
 * Returns nothing when adopt goes on as it always did (no team here, this session's own team, or a folder or task adopt was told).
 */
export async function autoTakeover(args: { task?: string; dir?: string }, sessionId: string, ctx: CommandContext): Promise<CliResult | undefined> {
  if (args.dir) return undefined;
  const store = adoptStore(ctx.env);
  let session;
  try {
    session = await readSession(sessionId);
  } catch {
    return undefined;
  }
  if (session.parentId) return undefined;
  const target = autoTarget(store, session.directory, sessionId, teamIdForSession(sessionId));
  if (target.kind === 'ambiguous') return { code: 1, err: `More than one team lives in ${session.directory}: ${target.candidates.map(t => `${t.id.slice(0, 8)} "${t.name}"`).join(', ')}. Tell the user and ask which project they mean.\n` };
  if (target.kind === 'none') return undefined;
  return takeoverResult({ team: target.team.id, session: sessionId, task: args.task }, ctx);
}

interface TakeoverArgs { team?: string; session?: string; dryRun?: boolean; force?: boolean; task?: string }

export async function runTakeover(args: TakeoverArgs, ctx: CommandContext): Promise<CliResult> {
  const sessionId = (args.session ?? ctx.env.OPENCODE_SESSION_ID)?.trim() || undefined;
  if (!sessionId) return { code: 2, err: `${NO_SESSION}\n` };
  if (!SESSION_ID.test(sessionId)) return { code: 2, err: `"${sessionId}" is not an opencode session id (ses_...)\n` };
  try {
    const store = adoptStore(ctx.env);
    let teamId = args.team;
    if (!teamId) {
      // No team id: the session is in a project folder, and the team whose folder it is is the one to take over.
      const session = await readSession(sessionId);
      const found = teamForDirectory(store, session.directory, sessionId);
      if (found.candidates.length > 1) return { code: 1, err: `More than one team lives in ${session.directory}; say which: ateam team takeover <team id>\n${found.candidates.map(t => `  ${t.id.slice(0, 8)} "${t.name}" (orchestrator session ${t.orchestrator!.sessionId})`).join('\n')}\n` };
      if (!found.team) {
        const hint = liveTeamsHint(store);
        const own = found.own ? `This session already is the orchestrator of team ${found.own.id.slice(0, 8)} "${found.own.name}": \`ateam team attach\` reopens it.\n` : '';
        return { code: found.own ? 1 : 4, err: `${own}${found.own ? '' : `No team to take over here: ${session.directory} is not the folder of a team that has an orchestrator. Open the session in the team's project folder, or name the team: ateam team takeover <team id>.\n${hint ? `Teams:\n${hint}\n` : ''}`}` };
      }
      teamId = found.team.id;
    }
    return await takeover(store, teamId, sessionId, args, ctx);
  } catch (error) {
    return { code: 1, err: `${safeMessage(error)}\n` };
  }
}

const takeoverResult = async (args: TakeoverArgs & { team: string; session: string }, ctx: CommandContext): Promise<CliResult> => {
  try {
    return await takeover(adoptStore(ctx.env), args.team, args.session, args, ctx);
  } catch (error) {
    return { code: 1, err: `${safeMessage(error)}\n` };
  }
};

async function takeover(store: ReturnType<typeof adoptStore>, teamId: string, sessionId: string, args: TakeoverArgs, ctx: CommandContext): Promise<CliResult> {
  const outcome = await takeoverTeam({
    readSession, connect: () => connectPaseo(ctx.url), store,
    scheduleActivation: (id, options) => spawnActivation(ctx, id, options),
  }, { teamId, sessionId, dryRun: args.dryRun, force: args.force, ...(args.task ? { task: args.task } : {}) });
  const code = outcome.status === 'move-needed' ? 3 : outcome.status === 'refused' ? 1 : outcome.status === 'taken-over' && outcome.rehome.checks.some(c => !c.ok) ? 1 : 0;
  return { code, out: describeTakeover(outcome, { team: teamId }), json: outcome };
}
