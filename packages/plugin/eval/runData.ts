// What one eval run left behind, read back from the run folder (written by run.ts) for the grader.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '../server/protocol';
import type { LoggedEvent } from '../server/tasks/EventLog';
import type { Team } from '../server/projects';
import type { AgentUsage } from './report';
import type { TimelineItem } from './timeline';

/** One line of a player's answers.md: `<tag> | <asker> | <question> | <answer>`. */
export interface LoggedAnswer {
  tag: string;
  asker: string;
  question: string;
  answer: string;
}

/** A player's own files: the ground truth. */
export interface PlayerTruth {
  label: string;
  number?: number;
  salt?: string;
  commitment?: string;
  answers: LoggedAnswer[];
}

export interface ReportedPlayer {
  label: string;
  sessionId?: string;
  commitment?: string;
  number?: number;
  questions?: number;
}

export interface RunResult {
  projectId?: string;
  players?: ReportedPlayer[];
  notes?: string;
}

export interface RunMeta {
  scenario?: string;
  commit?: string;
  teamId?: string;
  players?: number;
  max?: number;
  orchestrator?: string;
  playerProviders?: string[];
  outcome?: string;
  wallSeconds?: number;
  timeLimitSeconds?: number;
}

/** An agent of the team, from agents.json, with its timeline. */
export interface AgentRun {
  agentId: string;
  label: string;
  provider: string;
  paneSessionId?: string;
  /** When it was archived (a retired member); absent: still running. */
  archivedAt?: string;
  items: TimelineItem[];
}

export interface RunData {
  dir: string;
  meta: RunMeta;
  result?: RunResult;
  resultError?: string;
  timedOut: boolean;
  players: PlayerTruth[];
  team?: Team;
  teamFile?: string;
  tasks: Task[];
  events: LoggedEvent[];
  agents: AgentRun[];
  usage: AgentUsage[];
  /** What ending the team returned (end.json); absent: the runner did not end it. */
  end?: { closed?: string[]; kept?: Array<{ label: string; reason: string }>; workspaceArchived?: boolean; error?: string };
  /** The sessions left in the team's iTerm group after it ended (panes.json); absent: not listed. */
  panes?: Array<{ sessionId?: string }>;
  /** The permission requests the runner answered. */
  permissions: Array<{ title?: string; request?: { name?: string } }>;
}

function readJson<T>(path: string): { value?: T; error?: string } {
  if (!existsSync(path)) return { error: 'missing' };
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) as T };
  } catch (error) {
    return { error: `invalid JSON: ${(error as Error).message}` };
  }
}

function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').flatMap(line => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line) as T]; } catch { return []; }
  });
}

export function parseAnswers(text: string): LoggedAnswer[] {
  return text.split('\n').flatMap(line => {
    const parts = line.split(' | ');
    if (parts.length < 4) return [];
    return [{ tag: parts[0].trim(), asker: parts[1].trim(), question: parts.slice(2, -1).join(' | ').trim(), answer: parts[parts.length - 1].trim() }];
  });
}

function readPlayer(dir: string, label: string): PlayerTruth {
  const read = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : undefined);
  const [number, salt] = (read('secret.txt') ?? '').trim().split(/\s+/);
  return {
    label,
    ...(number && Number.isInteger(Number(number)) ? { number: Number(number) } : {}),
    ...(salt ? { salt } : {}),
    ...(read('commitment.txt')?.trim() ? { commitment: read('commitment.txt')!.trim() } : {}),
    answers: parseAnswers(read('answers.md') ?? ''),
  };
}

/** The last usage snapshot of each agent (usage.jsonl has one line per change). */
function lastUsage(dir: string, agents: AgentRun[]): AgentUsage[] {
  const last = new Map<string, any>();
  for (const line of readLines<any>(join(dir, 'usage.jsonl'))) if (line.usage) last.set(line.agentId, line.usage);
  return agents.map(agent => {
    const usage = last.get(agent.agentId);
    return {
      label: agent.label, provider: agent.provider,
      ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage?.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
      ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      ...(usage?.totalCostUsd !== undefined ? { costUsd: usage.totalCostUsd } : {}),
    };
  });
}

export function loadRun(dir: string): RunData {
  const meta = readJson<RunMeta>(join(dir, 'meta.json')).value ?? {};
  const result = readJson<RunResult>(join(dir, 'result.json'));
  const summary = readJson<Array<{ agentId: string; title?: string; provider: string; archivedAt?: string | null; metadata?: any }>>(join(dir, 'agents.json')).value ?? [];
  const agents: AgentRun[] = summary.map(agent => {
    const timeline = readJson<{ items?: TimelineItem[] }>(join(dir, 'timelines', `${agent.agentId}.json`)).value;
    return {
      agentId: agent.agentId,
      label: agent.metadata?.team?.label ?? agent.title ?? agent.agentId,
      provider: agent.provider,
      ...(agent.metadata?.team?.paneSessionId ? { paneSessionId: agent.metadata.team.paneSessionId } : {}),
      ...(agent.archivedAt ? { archivedAt: agent.archivedAt } : {}),
      items: timeline?.items ?? [],
    };
  });
  const teamDir = join(dir, 'team');
  const tasksDir = join(teamDir, 'tasks');
  const playersDir = join(dir, 'players');
  const panes = readJson<unknown>(join(dir, 'panes.json')).value;
  return {
    dir,
    meta,
    ...(result.value ? { result: result.value } : { resultError: result.error }),
    timedOut: existsSync(join(dir, 'TIMED_OUT')),
    players: existsSync(playersDir) ? readdirSync(playersDir).sort().map(label => readPlayer(join(playersDir, label), label)) : [],
    ...(readJson<Team>(join(teamDir, 'team.json')).value ? { team: readJson<Team>(join(teamDir, 'team.json')).value } : {}),
    ...(existsSync(join(teamDir, 'TEAM.md')) ? { teamFile: readFileSync(join(teamDir, 'TEAM.md'), 'utf8') } : {}),
    tasks: existsSync(tasksDir) ? readdirSync(tasksDir).filter(f => f.endsWith('.json')).flatMap(f => readJson<Task>(join(tasksDir, f)).value ?? []) : [],
    events: readLines<LoggedEvent>(join(teamDir, 'events.jsonl')),
    ...(readJson<RunData['end']>(join(dir, 'end.json')).value ? { end: readJson<RunData['end']>(join(dir, 'end.json')).value } : {}),
    ...(Array.isArray(panes) ? { panes: panes as RunData['panes'] } : {}),
    agents,
    usage: lastUsage(dir, agents),
    permissions: readLines(join(dir, 'permissions.jsonl')),
  };
}
