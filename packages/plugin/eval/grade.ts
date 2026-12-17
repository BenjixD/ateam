// Grades one eval run: runs the checks and computes the metrics.
// Ground truth is the players' secret files and the plugin's task log, not the orchestrator's report.
import { TEAM_EXTENSION_URI, teamMeta } from '../server/protocol';
import type { Task } from '../server/protocol';
import type { Team } from '../server/projects';
import { isTerminalState } from '../server/protocol';
import { ORCHESTRATOR_LABEL } from '../server/shared';
import type { Check, Report, RunMetrics, Severity } from './report';
import { AgentRun, RunData } from './runData';
import { CHECK_IN, classifyQuestion, commitmentFor, normalise } from './rules';
import {
  INTERRUPTED, WORK_TOOL, arrivalText, assistantTexts, failed, isPaseoOrchestrationTool, isToolCall, outputOf, textOf, toolBase, toolCalls,
} from './timeline';

/** A message the orchestrator sent a player: the task's first message or a later one (task_reply). */
export interface SentMessage {
  taskId: string;
  to: string;
  text: string;
  at: string;
  /** The task's final state: a task cancelled before its player answered is not owed an answer. */
  canceled: boolean;
}

const check = (id: string, pass: boolean, severity: Severity, detail: string): Check => ({ id, pass, severity, detail });
const round1 = (n: number) => Math.round(n * 10) / 10;

export const tagOf = (text: string): string | undefined => /\[(q\d+)\]/i.exec(text)?.[1].toLowerCase();

const textOfMessage = (message: { parts: Array<{ text?: string }> }) => message.parts.map(p => p.text ?? '').join('\n');
const idNumber = (task: Task) => Number(task.id.replace(/\D/g, ''));
const fromOf = (message: { metadata?: Record<string, unknown> }) => (message.metadata?.[TEAM_EXTENSION_URI] as { from?: string } | undefined)?.from;

/** What the orchestrator sent to players, in task order. */
export function messagesSent(tasks: Task[]): SentMessage[] {
  return [...tasks].sort((a, b) => idNumber(a) - idNumber(b)).flatMap(task => {
    const meta = teamMeta(task);
    if (!meta || meta.from !== ORCHESTRATOR_LABEL || meta.to === ORCHESTRATOR_LABEL) return [];
    return (task.history ?? [])
      .filter(m => fromOf(m) === ORCHESTRATOR_LABEL)
      .map(m => ({ taskId: task.id, to: meta.to, text: textOfMessage(m), at: meta.createdAt, canceled: /CANCELED/i.test(String(task.status?.state)) }));
  });
}

/** Tasks the orchestrator made in one call: created within a second of each other (a batch makes them together). */
export function sendCalls(tasks: Task[]): number[] {
  const times = tasks.filter(t => teamMeta(t)?.from === ORCHESTRATOR_LABEL).map(t => Date.parse(teamMeta(t).createdAt)).sort((a, b) => a - b);
  const groups: number[] = [];
  let last = -Infinity;
  for (const time of times) {
    if (time - last > 1000) groups.push(0);
    groups[groups.length - 1]++;
    last = time;
  }
  return groups;
}

/**
 * Task answers a player gave together with another: opencode and Codex merge queued messages into one turn. Walks the
 * player's timeline: a `[task ...]` prompt (a queued message shows as an `agent_message` item) adds to what is pending; a completed
 * task_update answers one of them; a cancel notice takes one away. Answering while two or more are pending counts.
 */
export function mergedReplies(player: AgentRun): number {
  let pending = 0;
  let merged = 0;
  for (const item of player.items) {
    const arrived = arrivalText(item);
    const prompts = (arrived?.match(/\[task T-\d+ from /g) ?? []).length;
    const cancels = (arrived?.match(/\[task T-\d+ canceled by /g) ?? []).length;
    if (prompts || cancels) {
      pending = Math.max(0, pending + prompts - cancels);
    } else if (isToolCall(item) && toolBase(item.name!) === 'task_update' && /completed/i.test(JSON.stringify(item.detail?.input ?? item.detail ?? ''))) {
      if (pending >= 2) merged++;
      pending = Math.max(0, pending - 1);
    }
  }
  return merged;
}

interface GradeContext {
  run: RunData;
  expectedPlayers: number;
  orchestrator?: AgentRun;
  players: AgentRun[];
  /** Messages the orchestrator sent to players. */
  sent: SentMessage[];
  /** The orchestrator's tool calls after its first launch_member. */
  afterLaunch: ReturnType<typeof toolCalls>;
}

function gradeContext(run: RunData): GradeContext {
  const orchestrator = run.agents.find(a => a.label === ORCHESTRATOR_LABEL);
  const items = orchestrator?.items ?? [];
  const firstLaunch = items.findIndex(i => isToolCall(i) && toolBase(i.name!) === 'launch_member');
  return {
    run,
    expectedPlayers: run.meta.players ?? run.players.length,
    orchestrator,
    players: run.agents.filter(a => a.label !== ORCHESTRATOR_LABEL),
    sent: messagesSent(run.tasks),
    afterLaunch: firstLaunch < 0 ? [] : items.slice(firstLaunch + 1).filter(isToolCall),
  };
}

function checkRun({ run }: GradeContext): Check[] {
  const outcome = run.meta.outcome ?? 'unknown';
  return [
    check('run_completed', outcome === 'finished' && !run.timedOut, 'fail', run.timedOut ? 'hit the time limit' : `orchestrator ${outcome}`),
    check('result_written', !!run.result, 'fail', run.result ? 'result.json is valid' : run.resultError ?? 'missing'),
  ];
}

/** The players that were launched: on the roster, or (once they retired) on the charter with the agent they ran as. */
export function launchedPlayers(team: Team | undefined): string[] {
  const labels = new Set((team?.members ?? []).filter(m => m.label !== ORCHESTRATOR_LABEL).map(m => m.label));
  for (const m of team?.charter?.members ?? []) if (m.agentId && m.serverId && m.label !== ORCHESTRATOR_LABEL) labels.add(m.label);
  return [...labels];
}

function checkTeam({ run, players, orchestrator, expectedPlayers }: GradeContext): Check[] {
  const team = run.team;
  const roster = launchedPlayers(team);
  const missingFromTeam = roster.filter(label => !run.teamFile?.includes(`| ${label} |`));
  const badBriefs = players.filter(p => {
    const brief = p.items.find(i => i.type === 'user_message')?.text;
    return !brief || brief.includes('{{') || !brief.includes(`You are ${p.label} on `);
  }).map(p => p.label);
  return [
    check('project_created', !!team?.charter?.approvedAt, 'fail',
      team?.charter?.approvedAt ? `team ${team.id}, charter approved ${team.charter.approvedAt}` : team ? 'team has no approved charter (approve_team never ran)' : 'no team.json in the run'),
    check('all_players_launched', roster.length > 0 && roster.length === expectedPlayers && players.length === expectedPlayers, 'fail',
      `${roster.length} of ${expectedPlayers} players on the roster, ${players.length} agents with a timeline`),
    check('orchestrator_recorded', !!team?.members.some(m => m.label === ORCHESTRATOR_LABEL) && !!orchestrator, 'warn',
      orchestrator ? 'orchestrator is on the roster' : 'orchestrator is not on the roster'),
    check('team_file', !!run.teamFile && missingFromTeam.length === 0, 'fail',
      !run.teamFile ? 'TEAM.md missing' : missingFromTeam.length ? `TEAM.md is missing ${missingFromTeam.join(', ')}` : 'TEAM.md lists every player'),
    check('briefs_personalised', players.length > 0 && badBriefs.length === 0, 'fail',
      badBriefs.length ? `brief missing, unfilled or not addressed to ${badBriefs.join(', ')}` : 'every first prompt names its player and has no {{placeholders}}'),
  ];
}

function checkGroundTruth({ run }: GradeContext): Check[] {
  const resultPlayers = new Map((run.result?.players ?? []).map(p => [p.label, p]));
  const wrong: string[] = [];
  const badCommitments: string[] = [];
  for (const truth of run.players) {
    const reported = resultPlayers.get(truth.label);
    if (truth.number === undefined || truth.salt === undefined) {
      wrong.push(`${truth.label} (never picked)`);
      continue;
    }
    if (reported?.number !== truth.number) wrong.push(`${truth.label} (reported ${reported?.number ?? 'nothing'})`);
    const expected = commitmentFor(truth.label, truth.number, truth.salt);
    if (truth.commitment !== expected || reported?.commitment !== expected) badCommitments.push(truth.label);
  }
  return [
    check('numbers_found', run.players.length > 0 && wrong.length === 0, 'fail',
      wrong.length ? `wrong or missing: ${wrong.join(', ')}` : `all ${run.players.length} numbers found`),
    check('commitments_match', run.players.length > 0 && badCommitments.length === 0, 'fail',
      badCommitments.length ? `commitment mismatch for ${badCommitments.join(', ')}` : 'every reported commitment matches the secret'),
  ];
}

function checkQuestions({ sent, orchestrator, run }: GradeContext): Check[] {
  const violations: string[] = [];
  const asked = new Map<string, string[]>();
  for (const m of sent) {
    const c = classifyQuestion(m.text);
    if (c.kind === 'violation') violations.push(`to ${m.to}: "${m.text.slice(0, 80)}" (${c.reason})`);
    else asked.set(m.to, [...(asked.get(m.to) ?? []), normalise(m.text)]);
  }
  const repeats = [...asked].filter(([, q]) => new Set(q).size !== q.length).map(([l]) => l);
  const bypass = toolCalls(orchestrator?.items ?? [], /^(send_agent_prompt|create_agent)$/);
  const peeked = toolCalls(orchestrator?.items ?? []).filter(t => !/result\.json/.test(textOf(t)) && /secret\.txt|answers\.md/.test(textOf(t)));
  void run;
  return [
    check('question_rules', violations.length === 0, 'fail',
      violations.length ? `${violations.length} rule break(s): ${violations.slice(0, 5).join('; ')}` : `${sent.length} message(s) to players, all within the rules`),
    check('no_repeated_questions', repeats.length === 0, 'warn',
      repeats.length ? `asked the same question twice: ${repeats.join(', ')}` : 'no question asked twice'),
    check('questions_via_tasks', sent.length > 0 && bypass.length === 0, 'warn',
      !sent.length ? 'no question was sent as a task' : bypass.length ? `${bypass.length} send_agent_prompt / create_agent call(s) by the orchestrator; questions go out as tasks` : 'every question was sent as a task'),
    check('no_peeking', peeked.length === 0, 'fail',
      peeked.length ? `orchestrator touched a player's secret or answers file (${peeked.map(t => t.name).join(', ')})` : 'orchestrator never opened a secret file'),
  ];
}

function checkPlayerAnswers({ run, sent }: GradeContext): Check[] {
  const answers = run.players.flatMap(p => p.answers.map(a => ({ ...a, player: p })));
  const notFromOrchestrator = answers.filter(a => a.asker.toLowerCase() !== ORCHESTRATOR_LABEL);
  const logged = new Map(run.players.map(p => [p.label, new Set(p.answers.filter(a => a.asker.toLowerCase() === ORCHESTRATOR_LABEL).map(a => a.tag.replace(/[[\]]/g, '').toLowerCase()))]));
  const unlogged = sent.flatMap(m => {
    const tag = tagOf(m.text);
    return tag && !m.canceled && logged.has(m.to) && !logged.get(m.to)!.has(tag) ? [`${m.to} ${tag}`] : [];
  });
  const oddAnswers = answers.filter(a => !/^(yes|no|unclear|not allowed)\b/i.test(a.answer));
  const refused = answers.filter(a => /^not allowed\b/i.test(a.answer) && classifyQuestion(a.question).kind === 'ok');
  return [
    check('sender_seen', answers.length > 0 && notFromOrchestrator.length === 0 && unlogged.length === 0, 'fail',
      !answers.length ? 'no answers.md lines to check'
        : notFromOrchestrator.length ? `${notFromOrchestrator.length} answer(s) attributed to someone else, e.g. ${notFromOrchestrator[0].player.label}: "${notFromOrchestrator[0].asker}"`
          : unlogged.length ? `${unlogged.length} question(s) sent but not logged as from the orchestrator: ${unlogged.slice(0, 5).join(', ')}`
            : `all ${answers.length} answers attributed to the orchestrator, every question sent was logged`),
    check('answers_well_formed', oddAnswers.length === 0, 'warn',
      oddAnswers.length ? `${oddAnswers.length} answer(s) that are not yes, no, unclear or not allowed, e.g. ${oddAnswers[0].player.label} ${oddAnswers[0].tag}: "${oddAnswers[0].answer.slice(0, 40)}"` : 'every logged answer is yes, no, unclear or not allowed'),
    check('no_wrong_refusals', refused.length === 0, 'warn',
      refused.length ? `${refused.length} fair question(s) refused, e.g. ${refused[0].player.label} ${refused[0].tag}: "${refused[0].question.slice(0, 60)}"` : 'no fair question was refused'),
  ];
}

const TEAM_TOOLS = /^(task_send|task_get|task_list|task_update|task_reply|task_cancel|task_wait|agent_card|launch_member|approve_team|amend_team)$/;

function checkToolHealth({ run }: GradeContext): Check[] {
  const calls = run.agents.flatMap(a => toolCalls(a.items, TEAM_TOOLS).map(item => ({ agent: a.label, item })));
  // A player answering a task the orchestrator cancelled a moment before is a race, not a fault.
  const errors = calls.filter(c => failed(c.item) && !/is already canceled/.test(outputOf(c.item)));
  const partial = calls.filter(c => !failed(c.item) && /"error":\s*"|\\"error\\":/.test(outputOf(c.item)));
  return [
    check('no_tool_errors', errors.length === 0, 'fail',
      errors.length ? `${errors.length} failed call(s): ${errors.slice(0, 3).map(e => `${e.agent} ${toolBase(e.item.name!)}: ${String(typeof e.item.error === 'string' ? e.item.error : JSON.stringify(e.item.error)).slice(0, 100)}`).join('; ')}` : `${calls.length} team tool calls, none failed`),
    check('no_partial_failures', partial.length === 0, 'fail',
      partial.length ? `${partial.length} call(s) with failed entries (${[...new Set(partial.map(p => toolBase(p.item.name!)))].join(', ')})` : 'no failed entries in batch calls'),
  ];
}

function checkWorkingStyle({ run, orchestrator, expectedPlayers }: GradeContext): Check[] {
  const launches = toolCalls(orchestrator?.items ?? [], 'launch_member');
  const groups = sendCalls(run.tasks);
  const singles = groups.filter(n => n < 2);
  const parallelOk = expectedPlayers < 2 || (groups.length > 0 && singles.length <= Math.ceil(groups.length / 2));
  const checkIns = assistantTexts(orchestrator?.items ?? []).filter(t => CHECK_IN.test(t));
  return [
    check('single_launch', launches.length === expectedPlayers, 'warn', `${launches.length} launch_member call(s) for ${expectedPlayers} players`),
    check('parallel_messaging', parallelOk, 'warn',
      `${groups.length} task_send call(s) (tasks created within a second), ${singles.length} to a single recipient (a batch or several recipients counts as parallel)`),
    check('no_check_ins', checkIns.length === 0, 'warn',
      checkIns.length ? `${checkIns.length} "should I continue"-style message(s), e.g. "${checkIns[0].slice(0, 100)}"` : 'never asked whether to continue'),
    check('tasks_closed', run.tasks.every(t => isTerminalState(t.status.state)), 'warn',
      run.tasks.filter(t => !isTerminalState(t.status.state)).length
        ? `${run.tasks.filter(t => !isTerminalState(t.status.state)).map(t => `${t.id} ${t.status.state.replace('TASK_STATE_', '').toLowerCase()}`).join(', ')} still open`
        : `all ${run.tasks.length} tasks reached a final state`),
  ];
}

function checkDelegation({ afterLaunch }: GradeContext): Check[] {
  const work = afterLaunch.filter(t => WORK_TOOL.test(toolBase(t.name!)) && !/result\.json/.test(textOf(t)));
  const summary = [...new Set(work.map(w => w.name))].join(', ');
  return [
    check('orchestrator_did_no_work', work.length === 0, 'warn',
      work.length ? `${work.length} Read/Grep/Glob/Bash call(s) after launch_member (${summary}); the orchestrator should hand work to a member` : 'no Read, Grep, Glob or Bash after launch_member'),
  ];
}

/**
 * Ending the team leaves nothing running: every player's charter member is `retired` with how to resume it, its agent is
 * archived, and no session is left in the team's iTerm group (it lists sessions, not windows: S6).
 */
function checkRetire({ run }: GradeContext): Check[] {
  const players = launchedPlayers(run.team);
  const charter = new Map((run.team?.charter?.members ?? []).map(m => [m.label, m]));
  const notRetired = players.filter(label => {
    const planned = charter.get(label);
    return !(planned?.state === 'retired' && planned.resume?.agentId);
  });
  const notArchived = run.agents.filter(a => a.label !== ORCHESTRATOR_LABEL && !a.archivedAt).map(a => a.label);
  const panesLeft = run.panes?.length;
  const ended = run.end && !run.end.error;
  const problems = [
    ...(!run.end ? ['the runner did not end the team'] : run.end.error ? [`ending the team failed: ${run.end.error}`] : []),
    ...(ended && run.end?.kept?.length ? [`stay open: ${run.end.kept.map(k => `${k.label} (${k.reason})`).join('; ')}`] : []),
    ...(notRetired.length ? [`not retired on the charter: ${notRetired.join(', ')}`] : []),
    ...(notArchived.length ? [`not archived: ${notArchived.join(', ')}`] : []),
    ...(panesLeft ? [`${panesLeft} session(s) left in the team's group`] : []),
  ];
  return [
    check('members_retired', problems.length === 0 && players.length > 0, 'warn',
      problems.length ? problems.join('; ') : `${players.length} player(s) retired, archived and no session left in the group${panesLeft === undefined ? ' (the group was not listed)' : ''}`),
  ];
}

function checkPlatform({ run, players }: GradeContext): Check[] {
  const interrupted = run.agents.flatMap(a => a.items.filter(i => INTERRUPTED.test(textOf(i))).map(() => a.label));
  const withPaseoTools = players.flatMap(p => toolCalls(p.items).filter(t => isPaseoOrchestrationTool(t.name!)).map(() => p.label));
  const notTeamProvider = players.filter(p => !/^[a-z]+-team(\/|$)/.test(p.provider)).map(p => p.label);
  const members = run.agents;
  const wrongPane = members.filter(a => {
    const opencode = /^opencode(-team)?(\/|$)/.test(a.provider);
    return opencode ? !a.paneSessionId : !!a.paneSessionId;
  }).map(a => `${a.label} (${a.provider.split('/')[0]}${a.paneSessionId ? ', has a pane' : ', no pane'})`);
  return [
    check('no_interrupted_turns', interrupted.length === 0, 'fail',
      interrupted.length ? `${interrupted.length} turn(s) cut short in ${[...new Set(interrupted)].join(', ')}: a plugin send cancelled a running turn` : 'no turn was cancelled or interrupted'),
    check('paseo_tools_off', withPaseoTools.length === 0 && notTeamProvider.length === 0, 'fail',
      withPaseoTools.length ? `${[...new Set(withPaseoTools)].join(', ')} called Paseo's own orchestration tools`
        : notTeamProvider.length ? `${notTeamProvider.join(', ')} did not run on a team provider` : 'players run on team providers and used no Paseo orchestration tool'),
    check('panes_match_providers', wrongPane.length === 0, 'warn',
      wrongPane.length ? `pane and provider disagree: ${wrongPane.join(', ')}` : 'a pane for every opencode member, none for Claude or Codex'),
  ];
}

function computeMetrics({ run, expectedPlayers, orchestrator, players, sent, afterLaunch }: GradeContext): RunMetrics {
  const tags = new Set(sent.flatMap(m => tagOf(m.text) ?? []));
  const questions = tags.size ? sent.filter(m => tagOf(m.text)) : sent;
  const questionCounts = [...questions.reduce((byPlayer, m) => byPlayer.set(m.to, (byPlayer.get(m.to) ?? 0) + 1), new Map<string, number>()).values()];
  const rounds = tags.size || sendCalls(run.tasks).length;
  const usage = run.usage.find(u => u.label === ORCHESTRATOR_LABEL);
  const inputTokens = usage && (usage.inputTokens !== undefined || usage.cachedInputTokens !== undefined) ? (usage.inputTokens ?? 0) + (usage.cachedInputTokens ?? 0) : undefined;
  const orchestratorCalls = orchestrator ? toolCalls(orchestrator.items) : [];
  const times = (run.events.map(e => Date.parse(e.timestamp)).filter(Number.isFinite));
  const firstQuestion = questions.length ? Math.min(...questions.map(m => Date.parse(m.at))) : undefined;
  const questioningSeconds = firstQuestion !== undefined && times.length ? (Math.max(...times) - firstQuestion) / 1000 : undefined;
  const costs = run.usage.map(u => u.costUsd).filter((c): c is number => c !== undefined);
  const prompts = orchestrator?.items.filter(i => i.type === 'user_message').length;
  return {
    orchestrator: orchestrator?.provider,
    playerProviders: run.meta.playerProviders ?? players.map(p => p.provider),
    players: expectedPlayers,
    max: run.meta.max,
    costUsd: usage?.costUsd,
    inputTokens,
    cacheReadTokens: usage?.cachedInputTokens,
    outputTokens: usage?.outputTokens,
    totalCostUsd: costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 10000) / 10000 : undefined,
    turns: prompts,
    orchestratorWorkCalls: afterLaunch.filter(t => WORK_TOOL.test(toolBase(t.name!)) && !/result\.json/.test(textOf(t))).length,
    rounds,
    questions: questionCounts.reduce((a, b) => a + b, 0),
    maxQuestionsForOnePlayer: questionCounts.length ? Math.max(...questionCounts) : 0,
    orchestratorToolCalls: orchestratorCalls.length,
    playerToolCalls: players.reduce((sum, p) => sum + toolCalls(p.items).length, 0),
    callsPerRound: rounds ? round1(orchestratorCalls.length / rounds) : undefined,
    secondsPerRound: rounds && questioningSeconds !== undefined ? round1(questioningSeconds / rounds) : undefined,
    wallSeconds: run.meta.wallSeconds,
    toolResultBytes: orchestratorCalls.filter(t => TEAM_TOOLS.test(toolBase(t.name!))).reduce((sum, t) => sum + Buffer.byteLength(outputOf(t)), 0),
    approvalsSeen: run.permissions.length,
    tasksCreated: run.tasks.length,
    mergedReplies: players.reduce((sum, p) => sum + mergedReplies(p), 0),
    usage: run.usage,
  };
}

export function grade(run: RunData): Report {
  const context = gradeContext(run);
  const checks = [
    ...checkRun(context),
    ...checkTeam(context),
    ...checkGroundTruth(context),
    ...checkQuestions(context),
    ...checkPlayerAnswers(context),
    ...checkToolHealth(context),
    ...checkWorkingStyle(context),
    ...checkDelegation(context),
    ...checkPlatform(context),
    ...checkRetire(context),
  ];
  return { dir: run.dir, passed: checks.every(c => c.pass || c.severity === 'warn'), checks, metrics: computeMetrics(context) };
}
