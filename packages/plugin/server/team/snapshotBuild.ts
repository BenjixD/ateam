// Makes snapshot.json (snapshotFile.ts) from what TeamState gathered for STATE.md and from the team's other records. Pure: no reads
// of its own, so what the file holds is what the callers passed in.
import { messageText, type Task } from '../protocol';
import { goalFileOf, isRemote, type ProjectItem, type Team } from '../model';
import { specTextOf } from '../model/projectGoals';
import { parseSpecs, type ParsedSpec } from '../model/specParse';
import { ORCHESTRATOR_LABEL } from '../shared';
import type { AgentUsage } from '../metrics';
import { countedUsd, localDay, spendOf } from '../metrics/spend';
import { budgetCountsOf, dailyBudgetOf } from './alwaysOn';
import { addTokens } from '../metrics/tokens';
import type { Decision, FollowUp, Snapshot } from './teamState';
import { SNAPSHOT_SCHEMA, type SnapshotBudget, type SnapshotFile, type SnapshotToday, type SnapshotGoal, type SnapshotGoalSpec, type SnapshotPr, type SnapshotUsage } from './snapshotFile';

/** `for` of a follow-up that waits on the user's answer or action, not on a member: the user's "Needs you" lists it. */
export const FOR_USER = 'user';

export const PR_URL = /https?:\/\/[^\s)>\]"]+\/pull\/\d+/;
const PR_PARTS = /^https?:\/\/[^/]+\/(.+)\/pull\/(\d+)$/;
const PERMISSION = /^\[permission\] (\S+) is waiting for the user's yes or no: (.*?)\.?(?:\n|$)/;
/** A goal that records a cap says it in a line: "Budget: $40", "spend cap $25.50". */
const BUDGET = /\b(?:budget|spend cap|cost cap)\b[^\n$\d]{0,20}\$\s?(\d[\d,]*(?:\.\d+)?)/i;

const RANK = { recorded: 0, artifact: 1, message: 2 } as const;

/** Every PR URL of one member's records: the one the orchestrator recorded, those of its tasks' artifacts, those its tasks' texts name. */
export function prLinks(member: string, recorded: string | undefined, tasks: Task[]): SnapshotPr[] {
  const found: SnapshotPr[] = [];
  const add = (url: string | undefined, source: SnapshotPr['source'], taskId?: string) => {
    for (const [match] of (url ?? '').matchAll(new RegExp(PR_URL, 'g'))) {
      const parts = PR_PARTS.exec(match);
      if (parts) found.push({ url: match, repo: parts[1], number: Number(parts[2]), member, source, ...(taskId ? { taskId } : {}) });
    }
  };
  add(recorded, 'recorded');
  for (const task of tasks) {
    for (const artifact of task.artifacts ?? []) for (const part of artifact.parts) { add(part.url, 'artifact', task.id); add(part.text, 'artifact', task.id); }
    add([messageText(task.status.message), ...(task.history ?? []).map(message => messageText(message))].join('\n'), 'message', task.id);
  }
  return found;
}

/** The team's PRs, from its own records only, each once: under the member whose claim is strongest (recorded, then an artifact, then a text; the first member on a tie). */
export function trackedPrs(per: SnapshotPr[][]): SnapshotPr[] {
  const best = new Map<string, SnapshotPr>();
  for (const prs of per) for (const pr of prs) {
    const have = best.get(pr.url);
    if (!have || RANK[pr.source] < RANK[have.source]) best.set(pr.url, pr);
  }
  return [...best.values()];
}

const usageOf = (label: string, usage: AgentUsage | undefined): SnapshotUsage | undefined => {
  if (!usage) return undefined;
  const tokens = usage.tokens || usage.unrecordedTokens ? addTokens(usage.tokens, usage.unrecordedTokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }) : undefined;
  const partial = Boolean(usage.gaps || usage.unrecordedTurns || usage.timeUnknown || usage.toolCallsUnknown);
  return {
    label,
    turns: usage.turns,
    activeMs: usage.activeMs,
    toolCalls: usage.toolCalls,
    ...(tokens ? { tokens: { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite } } : {}),
    ...(tokens?.cost ? { usd: tokens.cost } : {}),
    ...(partial ? { partial: true as const } : {}),
  };
};

const budgetOf = (team: Team): SnapshotBudget | undefined => {
  const project = team.project;
  for (const goal of (project?.goals ?? []).filter(g => g.status !== 'done')) {
    const text = [goal.text, (s => (s ? specTextOf(s) : ''))(goalFileOf(project!, goal.id)?.spec)].join('\n');
    const found = BUDGET.exec(text);
    const usd = found ? Number(found[1].replace(/,/g, '')) : NaN;
    if (Number.isFinite(usd)) return { usd, goal: goal.id };
  }
  return undefined;
};

const TITLE_MAX = 80;
const cut = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  if (one.length <= max) return one;
  const head = one.slice(0, max - 1);
  const space = head.lastIndexOf(' ');
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:.-]+$/, '')}…`;
};

/** A short title from a goal's text: without a leading `G6:`, up to its first sentence, cut to 80 characters. */
export const goalTitle = (text: string): string => cut(text.replace(/^\s*G\d+\s*[:.\u2014-]\s*/i, '').split(/(?<=[.!?])\s|\n/)[0] ?? text, TITLE_MAX);

const specOf = (s: ParsedSpec): SnapshotGoalSpec => ({
  ...(s.directive ? { directive: s.directive } : {}),
  ...(s.whyText ? { why: s.whyText } : {}),
  ...(s.outcome ? { outcome: s.outcome } : {}),
  ...(s.signal ? { signal: s.signal } : {}),
  ...(s.notText ? { not: s.notText } : {}),
  ...(s.assumed ? { assumed: s.assumed } : {}),
  ...(s.horizon ? { horizon: s.horizon } : {}),
  ...(s.review ? { review: s.review } : {}),
  ...(s.alternativesText ? { alternatives: s.alternativesText } : {}),
});

const goalOf = (team: Team, goal: ProjectItem): SnapshotGoal => {
  const project = team.project!;
  const spec = goalFileOf(project, goal.id)?.spec;
  const ascertained = goalFileOf(project, goal.id)?.ascertained;
  const pending = goalFileOf(project, goal.id)?.ascertainedPending;
  const parsed = spec ? parseSpecs(specTextOf(spec), spec.directive).filter(s => s.goal.toLowerCase() === goal.id.toLowerCase()).pop() : undefined;
  const state = parsed?.status?.toLowerCase();
  return {
    id: goal.id,
    text: goal.text,
    title: goalTitle(goal.text),
    status: goal.status === 'done' ? 'done' : 'active',
    ...(goal.status === 'done' && goal.doneAt ? { doneAt: goal.doneAt } : {}),
    ...(spec ? { specVersion: spec.version } : {}),
    ...(state === 'proposed' || state === 'approved' ? { specState: state } : {}),
    criteria: (parsed?.criteria ?? []).map(c => ({ id: c.id, ...(c.check ? { kind: c.check } : {}), by: c.by, text: c.text, ...(c.how ? { how: c.how } : {}), ...(c.quote ? { quote: c.quote } : {}), ...(c.mark ? { status: c.mark } : {}) })),
    ...(parsed ? { spec: specOf(parsed) } : {}),
    ...(ascertained ? { ascertained: { version: ascertained.version, text: ascertained.text, ...(ascertained.implied.length ? { implied: ascertained.implied } : {}), revisions: ascertained.revisions.map(r => ({ version: r.version, at: r.at, kind: r.kind, ...(r.ref ? { ref: r.ref } : {}), ...(r.quote ? { quote: r.quote } : {}), note: r.note })) } } : {}),
    ...(pending ? { ascertainedPending: { text: pending.text, ...(pending.implied?.length ? { implied: pending.implied } : {}), kind: pending.kind, ...(pending.ref ? { ref: pending.ref } : {}), ...(pending.quote ? { quote: pending.quote } : {}), at: pending.proposedAt } } : {}),
    questions: (goalFileOf(project, goal.id)?.questions ?? []).map(q => ({
      id: q.id, key: q.key, text: q.text, proposed: q.proposed, status: q.status,
      ...(q.status === 'answered' && q.answer && !q.forgotten ? { answer: q.answer } : {}),
    })),
  };
};

const decisionOf = (d: Decision) => ({ id: d.id, text: d.text, at: d.at });
const followUpOf = (f: FollowUp) => ({ id: f.id, text: f.text, ...(f.for ? { for: f.for } : {}), at: f.at });

export interface SnapshotSources {
  team: Team;
  /** What STATE.md is made from: the members, the decisions, the follow-ups, the merge order. */
  view: Snapshot;
  /** A member's tasks, newest first. */
  tasksOf: (label: string) => Task[];
  /** The PR the orchestrator recorded for a member. */
  recordedPr: (label: string) => string | undefined;
  /** Whether a PR may be listed (it is open): absent, every PR is. */
  prShown?: (url: string) => boolean;
  /** The notices still waiting for the orchestrator. */
  notices: string[];
  usageOf: (label: string) => AgentUsage | undefined;
  /** The requests members still wait on: shown under Needs you whether or not the notice was read, and gone once answered. */
  pendingPermissions?: Array<{ member: string; text: string }>;
  /** The team's metrics journal (an always-on team's day is counted from it, as `aoo status` does) and the time to count the day at. */
  metricsText?: () => string;
  now?: () => number;
}

/** An always-on team's counted spend today against its daily budget: the figure `aoo status` and the budget gate use. */
function todayOf(team: Team, from: SnapshotSources): SnapshotToday | undefined {
  if (!team.alwaysOn) return undefined;
  const day = localDay((from.now ?? Date.now)());
  const figures = spendOf(from.metricsText?.() ?? '', { day, since: team.alwaysOn.since });
  const counts = budgetCountsOf(team);
  return {
    day,
    usd: countedUsd(figures, counts),
    budgetUsd: dailyBudgetOf(team),
    counts,
    ...(figures.unpricedTurns > 0 ? { lowerBound: true } : {}),
  };
}

export function buildSnapshotFile(from: SnapshotSources): SnapshotFile {
  const { team, view } = from;
  const members: SnapshotFile['members'] = view.members.map(m => {
    const entry = team.members.find(r => r.label === m.label);
    // A member on another host has only a snapshot pane (a copy of its last turns): naming it would make a click focus the old copy, so it names none and every click asks the plugin for a fresh one.
    const pane = entry && isRemote(team, entry) ? undefined : entry?.paneSessionId ?? team.charter?.members.find(c => c.label === m.label)?.paneSessionId;
    return {
      label: m.label,
      ...(m.role ? { role: m.role } : {}),
      state: m.state,
      ...(m.agent ? { agent: m.agent } : {}),
      ...(m.task ? { task: { id: m.task.id, state: m.task.state, ...(m.task.summary ? { title: m.task.summary } : {}) } } : {}),
      openTasks: m.openTasks,
      ...(m.lastActivityAt ? { lastActiveAt: m.lastActivityAt } : {}),
      ...(pane ? { paneSessionId: pane } : {}),
      ...(m.worktree ? { worktree: m.worktree } : {}),
      ...(m.branch ? { branch: m.branch } : {}),
      ...(m.pr ? { pr: m.pr } : {}),
    };
  });
  const permissions = from.notices.filter(text => text.startsWith('[permission]')).map(text => {
    const found = PERMISSION.exec(text);
    return found ? { member: found[1], text: `${found[1]}: ${found[2]}` } : { text: text.split('\n')[0] };
  });
  // A read ask is one line for the member and the service, whichever request it names first: the notice's line and the live one are the same.
  const askOf = (text: string) => text.replace(/ \(first request: .*\)$/, '');
  for (const item of from.pendingPermissions ?? []) if (!permissions.some(p => askOf(p.text) === askOf(item.text))) permissions.push(item);
  const questions: SnapshotFile['needsYou']['questions'] = [];
  for (const goal of (team.project?.goals ?? []).filter(g => g.status !== 'done')) {
    for (const q of goalFileOf(team.project!, goal.id)?.questions ?? []) {
      if (q.status !== 'open' && q.status !== 'asked') continue;
      questions.push({ goal: goal.id, id: q.id, text: q.text, proposed: q.proposed, cost: q.cost, ...(q.needAt ? { needAt: q.needAt } : {}), status: q.status });
    }
  }
  const labels = view.members.map(m => m.label);
  const used = labels.map(label => usageOf(label, from.usageOf(label))).filter((u): u is SnapshotUsage => u !== undefined);
  const orchestrator = usageOf(ORCHESTRATOR_LABEL, from.usageOf(ORCHESTRATOR_LABEL));
  const dollars = [...used, ...(orchestrator ? [orchestrator] : [])].map(u => u.usd).filter((n): n is number => n !== undefined);
  const budget = budgetOf(team);
  const today = todayOf(team, from);
  return {
    schema: SNAPSHOT_SCHEMA,
    generatedAt: view.at,
    team: { id: team.id, name: team.name, ...(team.orchestrator?.sessionId ? { orchestratorSessionId: team.orchestrator.sessionId } : {}) },
    members,
    trackedPRs: trackedPrs(labels.map(label => prLinks(label, from.recordedPr(label), from.tasksOf(label)))).filter(pr => from.prShown?.(pr.url) ?? true),
    needsYou: {
      permissions,
      decisions: view.decisions.filter(d => d.needsUser).map(decisionOf),
      questions,
      followUps: view.followUps.filter(f => f.for === FOR_USER).map(followUpOf),
    },
    teamRecords: {
      decisions: view.decisions.filter(d => !d.needsUser).map(decisionOf),
      followUps: view.followUps.filter(f => f.for !== FOR_USER).map(followUpOf),
    },
    goals: (team.project?.goals ?? []).map(g => goalOf(team, g)),
    mergeOrder: view.mergeOrder,
    cost: {
      members: used,
      ...(orchestrator ? { orchestrator } : {}),
      ...(dollars.length ? { totalUsd: Math.round(dollars.reduce((a, b) => a + b, 0) * 1e6) / 1e6 } : {}),
      ...(budget ? { budget } : {}),
      ...(today ? { today } : {}),
    },
  };
}

