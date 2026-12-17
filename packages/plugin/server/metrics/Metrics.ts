// What each agent and each task cost: per agent and per task the turns, the wall-clock time the agent spent in them, the tool calls
// and the tokens. Kept by the plugin from the turn hooks (nothing is asked of the agents) in `metrics.json` in the team's folder; a
// task that is finished gets a `task.metrics` event in events.jsonl; `team_state` shows the figures.
//
// How the figures are made:
//   * time: `agent.turn.before` to `agent.turn.after`, as this plugin saw them (a turn it did not see start adds no time).
//   * tool calls: the distinct tool calls in that turn of the agent's timeline.
//   * tokens: the difference of the session's running totals (see tokens.ts) since the last reading for this agent. A turn whose
//     tokens could not be read adds to `tokenGaps` instead of to the tokens, so a total with gaps is a lower bound, and an agent whose
//     provider has no source never has `tokens` at all.
//   * a turn belongs to the tasks its agent held in it (open when it began, open when it ended, or updated by it in between); with
//     several they share it equally, with none it counts for the agent only. So the tasks' figures plus `unattributed` are the agent's.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { isTerminalState, teamMeta, type Task } from '../protocol';
import { writeFileAtomic } from '../shared';
import type { TaskService } from '../tasks';
import type { Identity } from '../team/identity';
import type { TeamStore } from '../team/store';
import { isOpencode } from '../team/providers';
import { addTokens, type TokenSource, type Tokens, tokensSince } from './tokens';

export interface Usage {
  turns: number;
  /** Milliseconds the agent was in a turn. */
  activeMs: number;
  toolCalls: number;
  /** Absent: never read for this agent or task. */
  tokens?: Tokens;
  /** Turns whose tokens could not be read: `tokens` is at least this much. */
  tokenGaps?: number;
}

export interface AgentUsage extends Usage {
  agentId: string;
  /** The provider session the totals come from, and the last totals read from it. */
  sessionId?: string;
  last?: Tokens;
  /** What the turns that belonged to no task added. */
  unattributed?: Usage;
}

export interface TaskUsage extends Usage {
  label: string;
  /** From the task's creation to its end (to now while it is open). */
  elapsedMs?: number;
}

interface Records {
  v: 1;
  agents: Record<string, AgentUsage>;
  tasks: Record<string, TaskUsage>;
}

export interface MetricsDeps {
  store: TeamStore;
  tasks: TaskService;
  identity: Pick<Identity, 'lookup'>;
  tokens: TokenSource;
  now?: () => number;
  log?: (message: string) => void;
}

interface Started {
  at: number;
  open: Set<string>;
}

const empty = (): Usage => ({ turns: 0, activeMs: 0, toolCalls: 0 });
const AGENT_WAIT_MS = 3_000;

/** `n` in `parts` shares that add up to `n`. */
function share(n: number, parts: number): number[] {
  const each = Math.floor(n / parts);
  return Array.from({ length: parts }, (_, i) => each + (i === 0 ? n - each * parts : 0));
}

function add(into: Usage, turn: { activeMs: number; toolCalls: number; tokens?: Tokens; gap: boolean }, parts: number, index: number): void {
  into.turns += index === 0 ? 1 : 0;
  into.activeMs += share(turn.activeMs, parts)[index];
  into.toolCalls += share(turn.toolCalls, parts)[index];
  if (turn.tokens) {
    const t = turn.tokens;
    const k = (n: number) => share(n, parts)[index];
    into.tokens = addTokens(into.tokens, { input: k(t.input), output: k(t.output), reasoning: k(t.reasoning), cacheRead: k(t.cacheRead), cacheWrite: k(t.cacheWrite), cost: t.cost / parts });
  }
  if (turn.gap) into.tokenGaps = (into.tokenGaps ?? 0) + 1;
}

export class Metrics {
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly cache = new Map<string, Records>();
  private readonly started = new Map<string, Started>();
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly deps: MetricsDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  private file(teamId: string): string {
    return join(this.deps.store.folder(teamId), 'metrics.json');
  }

  private records(teamId: string): Records {
    let found = this.cache.get(teamId);
    if (!found) {
      found = { v: 1, agents: {}, tasks: {} };
      try {
        const parsed = JSON.parse(readFileSync(this.file(teamId), 'utf8')) as Partial<Records>;
        found = { v: 1, agents: parsed.agents ?? {}, tasks: parsed.tasks ?? {} };
      } catch {
        // none yet
      }
      this.cache.set(teamId, found);
    }
    return found;
  }

  /** The agent's record: its totals carry over from an earlier agent of the same label (a reloaded or replaced member), its token baseline does not. */
  private agentRecord(teamId: string, label: string, agentId: string): AgentUsage {
    const records = this.records(teamId);
    const found = records.agents[label];
    if (found?.agentId === agentId) return found;
    const { last: _last, sessionId: _session, ...totals } = found ?? empty();
    return (records.agents[label] = { ...totals, agentId } as AgentUsage);
  }

  private openOf(teamId: string, label: string): Task[] {
    return this.deps.tasks.store.list(teamId, { to: label }).filter(task => !isTerminalState(task.status.state));
  }

  /** Runs `work` after what came before for the same agent: a turn's end and the next turn's start never overlap. */
  private serial(agentId: string, work: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(agentId) ?? Promise.resolve()).then(work).catch(error => this.log(`metrics: ${(error as Error).message}`));
    this.chains.set(agentId, next);
    return next;
  }

  /** `agent.turn.before`. Notes when the turn began and which tasks the agent held; the first time, also where its token totals stand. */
  turnStarted(paseo: PaseoApi, agent: PluginHookAgent): Promise<void> {
    const who = this.deps.identity.lookup(agent);
    if (!who) return Promise.resolve();
    this.started.set(agent.id, { at: this.now(), open: new Set(this.openOf(who.team.id, who.label).map(task => task.id)) });
    return this.serial(agent.id, async () => {
      if (this.agentRecord(who.team.id, who.label, agent.id).last) return;
      const sessionId = await this.sessionOf(paseo, agent.id);
      const totals = sessionId ? await this.deps.tokens(agent.provider, sessionId) : undefined;
      if (!totals || !sessionId) return;
      Object.assign(this.agentRecord(who.team.id, who.label, agent.id), { sessionId, last: totals });
      this.save(who.team.id);
    });
  }

  /** `agent.turn.after`. Adds the turn to its agent and its tasks. */
  turnEnded(paseo: PaseoApi, agent: PluginHookAgent, turnId: string | null): Promise<void> {
    const who = this.deps.identity.lookup(agent);
    if (!who) return Promise.resolve();
    const begun = this.started.get(agent.id);
    this.started.delete(agent.id);
    const endedAt = this.now();
    const teamId = who.team.id;
    const held = new Map<string, Task>();
    for (const task of this.deps.tasks.store.list(teamId, { to: who.label })) {
      const touched = begun !== undefined && task.status.timestamp !== undefined && Date.parse(task.status.timestamp) >= begun.at;
      if (!isTerminalState(task.status.state) || begun?.open.has(task.id) || touched) held.set(task.id, task);
    }
    return this.serial(agent.id, async () => {
      const toolCalls = await this.toolCalls(paseo, agent.id, turnId);
      const reading = await this.readTokens(paseo, agent, teamId, who.label);
      const turn = { activeMs: begun ? Math.max(0, endedAt - begun.at) : 0, toolCalls, tokens: reading.delta, gap: reading.gap };

      const records = this.records(teamId);
      const mine = this.agentRecord(teamId, who.label, agent.id);
      add(mine, turn, 1, 0);
      if (reading.sessionId) mine.sessionId = reading.sessionId;
      if (reading.last) mine.last = reading.last;

      const tasks = [...held.values()].sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
      if (tasks.length === 0) {
        mine.unattributed ??= empty();
        add(mine.unattributed, turn, 1, 0);
      }
      tasks.forEach((task, index) => {
        const into = (records.tasks[task.id] ??= { ...empty(), label: who.label });
        add(into, turn, tasks.length, index);
      });
      this.save(teamId);
      for (const task of tasks) if (isTerminalState(task.status.state)) this.announce(teamId, task);
    });
  }

  private async sessionOf(paseo: PaseoApi, agentId: string): Promise<string | undefined> {
    try {
      const ref = paseo.agents.ref(agentId);
      if (!ref.runtimeInfo?.sessionId) await Promise.race([ref.refresh(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), AGENT_WAIT_MS).unref?.())]);
      return ref.runtimeInfo?.sessionId ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async toolCalls(paseo: PaseoApi, agentId: string, turnId: string | null): Promise<number> {
    try {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true });
      const calls = new Set<string>();
      let anonymous = 0;
      for (const { item } of page.entries as unknown as Array<{ item: { type: string; callId?: string; turnId?: string } }>) {
        if (item.type !== 'tool_call') continue;
        if (turnId && item.turnId && item.turnId !== turnId) continue;
        if (item.callId) calls.add(item.callId); else anonymous++;
      }
      return calls.size + anonymous;
    } catch (error) {
      this.log(`metrics: could not read the tool calls of ${agentId}: ${(error as Error).message}`);
      return 0;
    }
  }

  private async readTokens(paseo: PaseoApi, agent: PluginHookAgent, teamId: string, label: string): Promise<{ delta?: Tokens; gap: boolean; last?: Tokens; sessionId?: string }> {
    const known = this.agentRecord(teamId, label, agent.id);
    const sessionId = known.sessionId ?? await this.sessionOf(paseo, agent.id);
    const totals = sessionId ? await this.deps.tokens(agent.provider, sessionId) : undefined;
    if (!sessionId || !totals) return { gap: isOpencode(agent.provider) };
    // No earlier reading (or another session): the totals are a starting point, not this turn's.
    if (!known.last || known.sessionId !== sessionId) return { gap: true, last: totals, sessionId };
    return { delta: tokensSince(totals, known.last), gap: false, last: totals, sessionId };
  }

  private save(teamId: string): void {
    try {
      writeFileAtomic(this.file(teamId), JSON.stringify(this.records(teamId), null, 2) + '\n');
    } catch (error) {
      this.log(`metrics: could not write the figures: ${(error as Error).message}`);
    }
  }

  /** The figures of a finished task, in the team's event log. */
  private announce(teamId: string, task: Task): void {
    const usage = this.task(teamId, task.id);
    if (!usage) return;
    try {
      this.deps.tasks.store.events(teamId).append('task.metrics', { teamId, taskId: task.id, ...usage }, new Date(this.now()));
    } catch (error) {
      this.log(`metrics: could not log the figures of ${task.id}: ${(error as Error).message}`);
    }
  }

  agent(teamId: string, label: string): AgentUsage | undefined {
    const found = this.records(teamId).agents[label];
    if (!found) return undefined;
    const { last: _last, sessionId: _session, ...usage } = found;
    return usage;
  }

  task(teamId: string, taskId: string): TaskUsage | undefined {
    const found = this.records(teamId).tasks[taskId];
    if (!found) return undefined;
    const task = this.deps.tasks.store.get(teamId, taskId);
    const created = task ? Date.parse(teamMeta(task).createdAt) : NaN;
    const ended = task ? (isTerminalState(task.status.state) ? Date.parse(task.status.timestamp ?? '') : this.now()) : NaN;
    return { ...found, ...(created && ended >= created ? { elapsedMs: ended - created } : {}) };
  }
}

const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const duration = (ms: number) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)}h` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

/** One line: `12m active · 4 turns · 80 tool calls · 1.2M tokens (in 5k, out 80k, cache read 1.1M, write 40k) · $3.20`. */
export function describeUsage(usage: Usage & { elapsedMs?: number }): string {
  const parts = [`${duration(usage.activeMs)} active`, ...(usage.elapsedMs !== undefined ? [`${duration(usage.elapsedMs)} elapsed`] : []), `${usage.turns} turn${usage.turns === 1 ? '' : 's'}`, `${usage.toolCalls} tool call${usage.toolCalls === 1 ? '' : 's'}`];
  const t = usage.tokens;
  if (t) {
    const all = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
    parts.push(`${compact(all)} tokens (in ${compact(t.input)}, out ${compact(t.output)}${t.reasoning ? `, reasoning ${compact(t.reasoning)}` : ''}, cache read ${compact(t.cacheRead)}, write ${compact(t.cacheWrite)})${usage.tokenGaps ? ` +${usage.tokenGaps} turn${usage.tokenGaps === 1 ? '' : 's'} unread` : ''}`);
    if (t.cost) parts.push(`$${t.cost.toFixed(2)}`);
  } else {
    parts.push('tokens not available');
  }
  return parts.join(' · ');
}
