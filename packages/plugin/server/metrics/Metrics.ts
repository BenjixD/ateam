// What each agent and each task cost: per agent and per task the turns, the wall-clock time the agent spent in them, the tool calls
// and the tokens. Kept by the plugin from the turn hooks (nothing is asked of the agents); a task that is found finished gets a
// `task.metrics` event in events.jsonl; `team_state` shows the figures.
//
// Durability. A turn is one line in `metrics.jsonl` in the team's folder, appended before the `agent.turn.after` hook returns (a
// failure is logged, never thrown into task flow). The file is only ever appended to, each line starting on a new line so a torn last
// line is skipped, and what a reader sees is a fold of it: lines with a key already seen are ignored. So a repeated hook, a retry, a
// reload, a second plugin process or a crash between steps neither loses a recorded turn nor counts one twice, and nothing is
// read-modify-written. A turn that was not recorded before a crash is missing (never half there); the same turn recorded again
// is recorded once. The key of a turn is its agent and its turn id; when Paseo gives none, the sequence number of the turn's first
// timeline entry (the same however often it is read); when neither is known the turn gets no key, and an `unrecorded` line says one
// turn is missing (a lower bound), instead of a key that a retry would not reproduce.
//
// Events. `task.metrics` in events.jsonl is DERIVED from the journal: one event per task, with its figures, once the journal has a
// turn of the task and the task is finished. `reconcile` writes the missing ones (it runs after every turn and the first time a team
// is touched after a start), so a crash between the journal and the event is repaired by the next turn of anyone in the team, with
// no replay of the hook. The check and the append run without an await between them, so two recorders in one process cannot both
// write one. (events.jsonl has one writer, the plugin process, as it always had; the journal is the authority.)
//
// How the figures are made:
//   * time: `agent.turn.before` to `agent.turn.after`, as this plugin saw them. A turn whose start it did not see has UNKNOWN time.
//   * tool calls: the distinct tool calls in that turn of the agent's timeline. A timeline that cannot be read is UNKNOWN, not zero.
//   * tokens: the difference of the session's running totals (see tokens.ts) between the end of the agent's last recorded turn and
//     the end of this one. Whenever the interval is ambiguous (no source for the provider, a read failed, no earlier reading, another
//     session) the turn has NO tokens and a named gap (`unsupported:<provider>`, `unread`, `no-baseline`), and the baseline starts again
//     from the next reading: what was used in that turn is never charged to a later turn or task. A total with gaps is a lower bound.
//   * a turn belongs to the tasks its agent held in it (open when it began, open when it ended, or updated in between); with several
//     it is SHARED: each gets 1/n of its turn, time, tool calls and tokens, and `sharedTurns` says how many of its turns were shared,
//     so those figures are estimates. With none it counts for the agent only (`unattributed`).
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { isTerminalState, teamMeta, type Task } from '../protocol';
import { teamMetaValue } from '../team/meta';
import type { TaskService } from '../tasks';
import type { Identity } from '../team/identity';
import type { TeamStore } from '../team/store';
import { baseProvider } from '../team/providers';
import { charterMemberOf } from '../model';
import type { TaskOrigin } from '../protocol';
import { DEFAULT_RATES, lacksCost, priceTokens, type RatesSource, rateFor } from './pricing';
import { isAutonomous, type Trigger } from './spend';
import { addTokens, type CompactionTokens, type CompactionUsage, noTokens, sumTokens, type TokenSource, type Tokens, tokensSince } from './tokens';
import { classifyTurn, type TurnPrompt } from './trigger';

export interface Usage {
  /** Turns taken part in; a turn shared by n tasks counts 1/n for each of them. */
  turns: number;
  /** Milliseconds in turns (the turns with a known time). */
  activeMs: number;
  /** Tool calls (the turns with a known count). */
  toolCalls: number;
  /** The tokens of the turns that have them. Absent: none of its turns did. */
  tokens?: Tokens;
  /** Turns without tokens, by reason: `unsupported:<provider>`, `unread`, `no-baseline`. Their tokens are in no figure: a lower bound. */
  gaps?: Record<string, number>;
  /** Turns whose time / tool calls are unknown (not zero). */
  timeUnknown?: number;
  toolCallsUnknown?: number;
  /** How many of the turns were shared with other tasks: the figures of those are estimates. */
  sharedTurns?: number;
  /** Of the dollars in `tokens.cost`: how many are an estimate from the tokens at a rate (the provider reported no cost for those turns). */
  estimatedUsd?: number;
}

export interface AgentUsage extends Usage {
  /** The agent of its latest turn (a label keeps its totals across a reload or a replacement). */
  agentId: string;
  provider?: string;
  /** What the turns that belonged to no task added. */
  unattributed?: Usage;
  /** Turns of this agent that are in no figure because they had no stable key: the figures are a lower bound by at least this many turns. */
  unrecordedTurns?: number;
  /** What those turns used, when it could be told: in none of the other figures, so the totals plus this are the whole. */
  unrecordedTokens?: Tokens;
}

export interface TaskUsage extends Usage {
  label: string;
  /** From the task's creation to its end (to now while it is open). */
  elapsedMs?: number;
}

/** What one turn left in the journal. */
interface TurnRecord {
  k: 'turn';
  key: string;
  label: string;
  agent: string;
  provider: string;
  at: string;
  session?: string;
  /** Absent: unknown. */
  activeMs?: number;
  toolCalls?: number;
  tokens?: Tokens;
  gap?: string;
  /** The session totals read at the end of the turn: the next turn's baseline. Absent: the next one has none. */
  totals?: Tokens;
  tasks: string[];
  /** What started the turn (see spend.ts). Absent: a line from before turns were tagged. */
  trigger?: Trigger;
  /** On a `compaction` turn: a line that adds what the compaction used after an earlier line was written (it timed out, or its usage was unread then). */
  topUp?: boolean;
  /** On a `compaction` turn: how the compaction ended. A failed one is recorded too (the model may have been called). */
  compaction?: 'completed' | 'failed' | 'timeout';
  /** For a `task` turn: who the chain of tasks behind it is for. Absent: not known (counted as asked). */
  origin?: TaskOrigin;
  /** The model the member runs on, from its charter entry: what a rate is looked up by. */
  model?: string;
  /** Dollars worked out from the tokens at a rate the user gave, for a provider that reported no cost. Never both with a reported cost. */
  estCost?: number;
}

/** The totals read at the start of an agent's turn that had no baseline. */
interface BaselineRecord {
  k: 'baseline';
  label: string;
  agent: string;
  session: string;
  totals: Tokens;
}

/** A turn that could not be given a key: it is not in any figure. */
interface UnrecordedRecord {
  k: 'unrecorded';
  label: string;
  agent: string;
  provider: string;
  at: string;
  /** The session totals read at its end: the next turn's baseline (absent: the next turn has none). */
  session?: string;
  totals?: Tokens;
  /** What it used, when known. Kept apart: in no agent or task figure. */
  tokens?: Tokens;
}

/** A compaction the plugin has asked for and not yet recorded: written when the request is accepted, so a plugin that stops before the end is written can still charge it (see `settleLate`). */
interface PendingRecord {
  k: 'pending';
  /** `<agent id>:compaction:<message id>`: the key of the line that will record it. */
  key: string;
  label: string;
  agent: string;
  provider: string;
  at: string;
  session: string;
}

type Record_ = TurnRecord | BaselineRecord | UnrecordedRecord | PendingRecord;

interface Folded {
  keys: Set<string>;
  agents: Map<string, AgentUsage>;
  tasks: Map<string, TaskUsage>;
  /** Per agent id: the last totals read, and of which session. */
  last: Map<string, { session: string; totals: Tokens }>;
  /** Per `<agent id>:<compaction id>`: how its first line said it ended, whether its usage was unread then, what the lines of it hold so far and how many there are. */
  compactions: Map<string, { status: string | undefined; unread: boolean; pending?: boolean; paid: Tokens; lines: number; session?: string; model?: string; provider?: string; label?: string; at?: string }>;
}

export interface MetricsDeps {
  store: TeamStore;
  tasks: TaskService;
  identity: Pick<Identity, 'lookup'>;
  tokens: TokenSource;
  /** What a compaction used, by its message ids: kept out of the session totals a turn is measured by, and given to the compaction. Absent: no split. */
  compactionUsage?: CompactionUsage;
  now?: () => number;
  log?: (message: string) => void;
  /** Longest wait for Paseo to say a session id or a timeline (default 5 s). */
  readMs?: number;
  /** The kind of prompt the plugin queued for this agent that its next turn will be (it does not consume it); absent: none was queued. */
  expected?: (agentId: string) => 'task' | 'plugin-restart' | undefined;
  /** Rates for tokens a provider put no price on (default: the built-in rates, see pricing.ts, and `rates.json` in the agent-teams home on top). */
  rates?: RatesSource;
}

interface Started {
  at: number;
  open: Set<string>;
  /** Who the agent was on its team when the turn began: used if it is no longer on the roster at the end (auto-retired, replaced). */
  who: { teamId: string; label: string };
  /** What the plugin had queued for the agent when the turn began. */
  expected?: 'task' | 'plugin-restart';
  /** Who the work of that queued prompt is for (the chain of tasks that led to it); absent: not known. */
  origin?: TaskOrigin;
  /** Who this turn is for, once worked out: what the tasks it sends inherit. */
  root?: TaskOrigin;
  paseo: PaseoApi;
}

const empty = (): Usage => ({ turns: 0, activeMs: 0, toolCalls: 0 });

function addTurn(into: Usage, turn: TurnRecord, weight: number, shared: boolean): void {
  into.turns += weight;
  if (turn.activeMs === undefined) into.timeUnknown = (into.timeUnknown ?? 0) + 1; else into.activeMs += turn.activeMs * weight;
  if (turn.toolCalls === undefined) into.toolCallsUnknown = (into.toolCallsUnknown ?? 0) + 1; else into.toolCalls += turn.toolCalls * weight;
  if (turn.tokens) {
    const t = turn.tokens;
    // A turn the provider put no price on counts at its estimate, so a team's dollars (the sidebar, task.metrics) are not short by it.
    const estimate = !(t.cost > 0) && turn.estCost ? turn.estCost : 0;
    if (estimate) into.estimatedUsd = (into.estimatedUsd ?? 0) + estimate * weight;
    into.tokens = addTokens(into.tokens, { input: t.input * weight, output: t.output * weight, reasoning: t.reasoning * weight, cacheRead: t.cacheRead * weight, cacheWrite: t.cacheWrite * weight, cost: (t.cost + estimate) * weight });
  } else {
    const gap = turn.gap ?? 'unread';
    into.gaps = { ...into.gaps, [gap]: (into.gaps?.[gap] ?? 0) + 1 };
  }
  if (shared) into.sharedTurns = (into.sharedTurns ?? 0) + 1;
}

function fold(text: string): Folded {
  const folded: Folded = { keys: new Set(), agents: new Map(), tasks: new Map(), last: new Map(), compactions: new Map() };
  for (const line of text.split('\n')) {
    let record: Record_;
    try { record = JSON.parse(line) as Record_; } catch { continue; }
    if (record?.k === 'baseline' && typeof record.agent === 'string' && record.totals) {
      folded.last.set(record.agent, { session: record.session, totals: record.totals });
    } else if (record?.k === 'unrecorded' && typeof record.label === 'string') {
      const mine = folded.agents.get(record.label) ?? { ...empty(), agentId: record.agent };
      mine.unrecordedTurns = (mine.unrecordedTurns ?? 0) + 1;
      if (record.tokens) mine.unrecordedTokens = addTokens(mine.unrecordedTokens, record.tokens);
      if (record.totals && record.session) folded.last.set(record.agent, { session: record.session, totals: record.totals });
      else folded.last.delete(record.agent);
      folded.agents.set(record.label, mine);
    } else if (record?.k === 'pending' && typeof record.key === 'string' && typeof record.session === 'string') {
      const id = /^(.+):compaction:(msg_[A-Za-z0-9]+)$/.exec(record.key);
      if (id && !folded.compactions.has(`${id[1]}:${id[2]}`)) folded.compactions.set(`${id[1]}:${id[2]}`, { status: undefined, unread: true, pending: true, paid: noTokens(), lines: 0, session: record.session, provider: record.provider, label: record.label, at: record.at });
    } else if (record?.k === 'turn' && typeof record.key === 'string' && Array.isArray(record.tasks) && !folded.keys.has(record.key)) {
      folded.keys.add(record.key);
      if (record.trigger === 'compaction') {
        const id = /^(.+):compaction:(msg_[A-Za-z0-9]+)(?::\+\d+)?$/.exec(record.key);
        if (id) {
          const mine = folded.compactions.get(`${id[1]}:${id[2]}`) ?? { status: record.compaction, unread: record.gap !== undefined, paid: noTokens(), lines: 0, ...(record.session ? { session: record.session } : {}), provider: record.provider, label: record.label, at: record.at };
          if (mine.pending && !record.topUp) { mine.pending = false; mine.status = record.compaction; mine.unread = record.gap !== undefined; }
          if (record.tokens) mine.paid = addTokens(mine.paid, record.tokens);
          if (record.session && !mine.session) mine.session = record.session;
          if (record.model && !mine.model) mine.model = record.model;
          mine.lines++;
          folded.compactions.set(`${id[1]}:${id[2]}`, mine);
        }
      }
      // A compaction is measured by its own usage, not by the totals: it leaves the agent's baseline where it is.
      if (record.trigger === 'compaction') { /* baseline untouched */ }
      else if (record.totals && record.session) folded.last.set(record.agent, { session: record.session, totals: record.totals });
      else folded.last.delete(record.agent);
      const mine = folded.agents.get(record.label) ?? { ...empty(), agentId: record.agent };
      mine.agentId = record.agent;
      mine.provider = record.provider;
      folded.agents.set(record.label, mine);
      addTurn(mine, record, 1, false);
      if (record.tasks.length === 0) addTurn((mine.unattributed ??= empty()), record, 1, false);
      for (const id of record.tasks) {
        const into = folded.tasks.get(id) ?? { ...empty(), label: record.label };
        folded.tasks.set(id, into);
        addTurn(into, record, 1 / record.tasks.length, record.tasks.length > 1);
      }
    }
  }
  return folded;
}

const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); timer.unref?.(); })]).finally(() => clearTimeout(timer));
};

export class Metrics {
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly cache = new Map<string, { size: number; mtime: number; folded: Folded }>();
  private readonly started = new Map<string, Started>();
  /** The compactions the plugin asked for, by agent: from the request on, their usage is theirs (also those in the journal, see `compactionsOf`). */
  private readonly asked = new Map<string, Set<string>>();
  /** The compactions this process asked for whose end it has not recorded yet (`<agent id>:<message id>`): it records them itself, so settlement leaves them be. */
  private readonly waiting = new Set<string>();
  private readonly chains = new Map<string, Promise<void>>();
  /** The tasks whose event this process knows is in the log. */
  private readonly announced = new Set<string>();

  constructor(private readonly deps: MetricsDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  private file(teamId: string): string {
    return join(this.deps.store.folder(teamId), 'metrics.jsonl');
  }

  /** The journal, folded; read again only when the file changed (this process's appends and another process's alike). */
  private folded(teamId: string): Folded {
    const file = this.file(teamId);
    let stat: { size: number; mtimeMs: number } | undefined;
    try { stat = statSync(file); } catch { /* none yet */ }
    if (!stat) return fold('');
    const cached = this.cache.get(teamId);
    if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs) return cached.folded;
    const folded = fold(readFileSync(file, 'utf8'));
    this.cache.set(teamId, { size: stat.size, mtime: stat.mtimeMs, folded });
    return folded;
  }

  private append(teamId: string, record: Record_): void {
    const file = this.file(teamId);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, '\n' + JSON.stringify(record));
  }

  private openOf(teamId: string, label: string): Task[] {
    return this.deps.tasks.store.list(teamId, { to: label }).filter(task => !isTerminalState(task.status.state));
  }

  /** Runs `work` after what came before for the same agent: a turn's end and the next turn's start never overlap. */
  private serial(agentId: string, work: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(agentId) ?? Promise.resolve()).then(work).catch(error => { this.log(`metrics: ${(error as Error).message}`); });
    this.chains.set(agentId, next);
    return next;
  }

  /**
   * `agent.turn.before`. Notes when the turn began and which tasks the agent held; when the agent has no token baseline, reads one
   * (the caller waits for it, so tokens a fast turn makes are not taken for the baseline). Never throws.
   */
  turnStarted(paseo: PaseoApi, agent: PluginHookAgent): Promise<void> {
    const who = this.deps.identity.lookup(agent);
    if (!who) return Promise.resolve();
    const teamId = who.team.id;
    const expected = this.deps.expected?.(agent.id) ?? this.deps.tasks.presence.expectedTurn(agent.id);
    const origin = this.deps.tasks.presence.expectedOriginOf(agent.id);
    this.started.set(agent.id, { at: this.now(), open: new Set(this.openOf(teamId, who.label).map(task => task.id)), who: { teamId, label: who.label }, paseo, ...(expected ? { expected } : {}), ...(origin ? { origin } : {}) });
    return this.serial(agent.id, async () => {
      this.reconcile(teamId);
      if (this.folded(teamId).last.has(agent.id)) return;
      const reading = await this.read(paseo, agent, teamId);
      if (reading.totals && reading.session) this.append(teamId, { k: 'baseline', label: who.label, agent: agent.id, session: reading.session, totals: reading.totals });
    });
  }

  /**
   * Who the turn the agent is in now is for, for a task it sends: what its own prompt says (a task, update or reminder from the plugin
   * carries the origin of the chain that made it; a restart is autonomous), else read from its timeline now (a typed prompt is asked;
   * a schedule, an event or a timeline that cannot be read is autonomous). Absent: the agent is not in a recorded turn.
   */
  async originOf(agentId: string): Promise<TaskOrigin | undefined> {
    const turn = this.started.get(agentId);
    if (!turn) return undefined;
    if (turn.expected === 'plugin-restart') return 'autonomous';
    if (turn.expected === 'task') return turn.origin ?? 'asked';
    if (turn.root) return turn.root;
    const { prompt } = await this.timeline(turn.paseo, agentId, null);
    const root: TaskOrigin = isAutonomous(classifyTurn(undefined, prompt)) ? 'autonomous' : 'asked';
    if (this.started.get(agentId) === turn) turn.root = root;
    return root;
  }

  /** The plugin asked for the compaction `id` of the agent's session: from now on its usage is its own, kept out of the totals every turn is measured by. */
  compactionRequested(agentId: string, id: string, pending?: { teamId: string; label: string; provider: string; session: string }): void {
    const ids = this.asked.get(agentId) ?? new Set<string>();
    ids.add(id);
    this.asked.set(agentId, ids);
    if (!pending) return;
    // Written at once, before the wait: the cost of a request that was accepted is owed even if this process stops before its end is recorded.
    this.waiting.add(`${agentId}:${id}`);
    try {
      this.append(pending.teamId, { k: 'pending', key: `${agentId}:compaction:${id}`, label: pending.label, agent: agentId, provider: pending.provider, at: new Date(this.now()).toISOString(), session: pending.session });
    } catch (error) {
      this.log(`metrics: could not note the compaction of ${pending.label} as pending: ${(error as Error).message}`);
    }
  }

  /** The ids of the compactions the plugin asked for on the agent's session: this process's requests and the ones in the journal. */
  private compactionsOf(teamId: string, agentId: string): string[] {
    const ids = new Set(this.asked.get(agentId) ?? []);
    const prefix = `${agentId}:`;
    for (const key of this.folded(teamId).compactions.keys()) if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    return [...ids];
  }

  /**
   * A compaction that ended without its whole usage on record (it timed out, or its usage could not be read then) goes on using the model
   * until it stops, and every turn is measured without what its message holds now. So whatever it holds beyond what its lines hold is added as
   * a line of its own (`topUp`), each increment once: the budget and the compaction figure see all of it, whenever it arrived.
   */
  private topUp(teamId: string, agent: PluginHookAgent, session: string, used: Record<string, CompactionTokens>, model: string | undefined): void {
    for (const [id, usage] of Object.entries(used)) {
      const mine = this.folded(teamId).compactions.get(`${agent.id}:${id}`);
      if (!mine || (mine.status === 'completed' && !mine.unread) || (mine.pending && this.waiting.has(`${agent.id}:${id}`))) continue;
      const more = tokensSince(usage, mine.paid);
      if (tokenTotal(more) === 0 && !(more.cost > 0)) continue;
      // Attributed as the request was (its label is on its first line), not as the roster says now: the member may have been replaced since.
      const label = mine.label ?? this.deps.identity.lookup(agent)?.label ?? agent.id;
      const record: TurnRecord = { k: 'turn', key: `${agent.id}:compaction:${id}:+${mine.lines}`, label, agent: agent.id, provider: agent.provider, at: new Date(this.now()).toISOString(), tasks: [], toolCalls: 0, trigger: 'compaction', topUp: true, session, tokens: more, ...(mine.status ? { compaction: mine.status as never } : {}) };
      // Priced as the compaction itself was: on the model its own message names (it may appear only after the request timed out), else the one noted
      // on its first line, not the one the member runs on now.
      this.price(record, usage.model ?? mine.model ?? model ?? this.modelOf(teamId, label));
      this.append(teamId, record);
    }
  }

  /**
   * The compaction the plugin asked for at idle has ended: its own turn in the journal (trigger `compaction`, no task), with what that
   * compaction used, read by its id. The session totals no turn is measured by hold that usage (`read`), so it is in this one figure and
   * in no turn's, whether a turn ran around it or not, and the baseline is not touched. Never throws.
   */
  compactionEnded(paseo: PaseoApi, agent: PluginHookAgent, compaction: { id: string; model?: string; session?: string; team?: { id: string; label: string }; activeMs?: number; status?: 'completed' | 'failed' | 'timeout' }): Promise<void> {
    // The team and label the request was made for, as the compactor knew them: the member may have been replaced while it ran (then the roster no longer knows this agent).
    const found = this.deps.identity.lookup(agent);
    const known = compaction.team ?? (found ? { id: found.team.id, label: found.label } : undefined);
    if (!known) { this.waiting.delete(`${agent.id}:${compaction.id}`); return Promise.resolve(); }
    const { id: teamId, label } = known;
    this.compactionRequested(agent.id, compaction.id);
    return this.serial(agent.id, async () => {
      try {
        const key = `${agent.id}:compaction:${compaction.id}`;
        if (this.folded(teamId).keys.has(key)) return;
        const reading = await this.read(paseo, agent, teamId);
        // The session the request went to, as the compactor knew it: the agent may have lost its runtime session since (then it is not asked of the agent again).
        const session = compaction.session ?? reading.session;
        const read = session && this.deps.compactionUsage ? (await this.deps.compactionUsage(session, [compaction.id]))?.[compaction.id] : undefined;
        const { model: ownModel, ...own } = read ?? ({} as CompactionTokens);
        const record: TurnRecord = { k: 'turn', key, label, agent: agent.id, provider: agent.provider, at: new Date(this.now()).toISOString(), tasks: [], toolCalls: 0, trigger: 'compaction', ...(compaction.status ? { compaction: compaction.status } : {}), ...(compaction.activeMs !== undefined ? { activeMs: compaction.activeMs } : {}) };
        if (session) record.session = session;
        // What the journal already holds for this request (a settlement by another run of the plugin, or an earlier look) is not charged again:
        // every path charges only the usage beyond what the request's lines hold, so a request is paid once however many of them reach it.
        const paid = this.folded(teamId).compactions.get(`${agent.id}:${compaction.id}`)?.paid;
        if (read) record.tokens = paid ? tokensSince(own as Tokens, paid) : (own as Tokens);
        else record.gap = session ? 'unread' : (reading.gap ?? 'unread');
        this.price(record, ownModel ?? compaction.model ?? reading.model ?? this.modelOf(teamId, label));
        this.append(teamId, record);
      } catch (error) {
        this.log(`metrics: could not record the compaction of ${label}: ${(error as Error).message}`);
      } finally {
        // Recorded (or not, and then its pending entry is settled like any other): the late-charge settlement may take it from here.
        this.waiting.delete(`${agent.id}:${compaction.id}`);
      }
    });
  }

  /**
   * `agent.turn.after`. Appends the turn to the journal and then writes the events that are missing. The caller waits; never throws.
   * It must run before the member can be retired (a retired member is no longer on the roster): the identity noted at the turn's start
   * stands in when the roster no longer has the agent.
   */
  turnEnded(paseo: PaseoApi, agent: PluginHookAgent, turnId: string | null): Promise<void> {
    const begun = this.started.get(agent.id);
    const found = this.deps.identity.lookup(agent);
    const target = found ? { teamId: found.team.id, label: found.label } : begun?.who;
    if (!target) return Promise.resolve();
    this.started.delete(agent.id);
    const endedAt = this.now();
    const { teamId, label } = target;
    const held = new Map<string, Task>();
    for (const task of this.deps.tasks.store.list(teamId, { to: label })) {
      const touched = begun !== undefined && task.status.timestamp !== undefined && Date.parse(task.status.timestamp) >= begun.at;
      if (!isTerminalState(task.status.state) || begun?.open.has(task.id) || touched) held.set(task.id, task);
    }
    const mine = [...held.values()].sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
    return this.serial(agent.id, async () => {
      let key = turnId ? `${agent.id}:${turnId}` : undefined;
      if (!key || !this.folded(teamId).keys.has(key)) {
        const timeline = await this.timeline(paseo, agent.id, turnId);
        key ??= timeline.firstSeq === undefined ? undefined : `${agent.id}:seq${timeline.firstSeq}`;
        if (!key) {
          this.log(`metrics: a turn of ${label} has no turn id and no timeline entry to key it by: it is not recorded`);
          // Its tokens are not charged to the next turn: the baseline moves to this turn's end (or goes, if it cannot be read).
          const reading = await this.read(paseo, agent, teamId);
          const last = this.folded(teamId).last.get(agent.id);
          const record: UnrecordedRecord = { k: 'unrecorded', label, agent: agent.id, provider: agent.provider, at: new Date(endedAt).toISOString() };
          if (reading.session && reading.totals) {
            record.session = reading.session;
            record.totals = reading.totals;
            if (last && last.session === reading.session) record.tokens = tokensSince(reading.totals, last.totals);
          }
          this.append(teamId, record);
        } else if (!this.folded(teamId).keys.has(key)) {
          const reading = await this.read(paseo, agent, teamId);
          const last = this.folded(teamId).last.get(agent.id);
          const record: TurnRecord = { k: 'turn', key, label, agent: agent.id, provider: agent.provider, at: new Date(endedAt).toISOString(), tasks: mine.map(task => task.id) };
          if (begun) record.activeMs = Math.max(0, endedAt - begun.at);
          if (timeline.calls !== undefined) record.toolCalls = timeline.calls;
          if (reading.session) record.session = reading.session;
          if (reading.totals) record.totals = reading.totals;
          if (reading.gap) record.gap = reading.gap;
          else if (reading.totals && last && last.session === reading.session) record.tokens = tokensSince(reading.totals, last.totals);
          else record.gap = 'no-baseline';
          record.trigger = classifyTurn(begun?.expected, timeline.prompt);
          if (record.trigger === 'task' && begun?.origin) record.origin = begun.origin;
          this.price(record, reading.model ?? this.modelOf(teamId, label));
          this.append(teamId, record);
        }
      }
      this.reconcile(teamId);
    });
  }

  /**
   * Late charges, taken in without a turn: a compaction that timed out (or whose usage was unread when it ended) goes on using the model, and the
   * only other time its extra usage is read is the next metrics read of that agent's session, which may be hours away (or never, if the agent is gone).
   * Every compaction of the team from the last day that did not end complete is read again, by its session, and what it holds beyond what its lines
   * hold becomes a line of its own, so the budget guard and `aoo status` see it whenever they look. Each increment is added once; never throws.
   */
  async settleLate(teamId: string): Promise<void> {
    if (!this.deps.compactionUsage) return;
    const since = this.now() - 24 * 3_600_000;
    const groups = new Map<string, { agent: string; session: string; provider: string; label: string; ids: string[] }>();
    for (const [key, entry] of this.folded(teamId).compactions) {
      if ((entry.status === 'completed' && !entry.unread) || !entry.session || !entry.provider || !entry.label || Date.parse(entry.at ?? '') < since) continue;
      const [agent, id] = [key.slice(0, key.lastIndexOf(':msg_')), key.slice(key.lastIndexOf(':msg_') + 1)];
      const group = groups.get(`${agent}:${entry.session}`) ?? { agent, session: entry.session, provider: entry.provider, label: entry.label, ids: [] };
      group.ids.push(id);
      groups.set(`${agent}:${entry.session}`, group);
    }
    await Promise.all([...groups.values()].map(group => this.serial(group.agent, async () => {
      const used = await this.deps.compactionUsage!(group.session, group.ids);
      if (!used) return;
      const agent = { id: group.agent, provider: group.provider, metadata: { team: teamMetaValue({ teamId, label: group.label }) } } as unknown as PluginHookAgent;
      this.topUp(teamId, agent, group.session, used, undefined);
    })));
  }

  /** The model the turn ran on (the session's own, else the charter's) and, for tokens the provider put no price on, what they cost at a rate. */
  private price(record: TurnRecord, model: string | undefined): void {
    if (model) record.model = model;
    if (record.tokens && lacksCost(record.tokens)) {
      const rate = rateFor(this.deps.rates?.() ?? DEFAULT_RATES, model);
      if (rate) record.estCost = priceTokens(record.tokens, rate);
    }
  }

  private modelOf(teamId: string, label: string): string | undefined {
    return charterMemberOf(this.deps.store.get(teamId)?.charter, label)?.model;
  }

  /** The session id and its totals, or why not: no source for the provider, or a read that failed. */
  private async read(paseo: PaseoApi, agent: PluginHookAgent, teamId: string): Promise<{ session?: string; totals?: Tokens; model?: string; gap?: string }> {
    const provider = baseProvider(agent.provider);
    if (provider !== 'opencode') return { gap: `unsupported:${provider}` };
    try {
      const ref = paseo.agents.ref(agent.id);
      if (!ref.runtimeInfo?.sessionId) await withTimeout(ref.refresh(), this.deps.readMs ?? 5_000);
      const session = ref.runtimeInfo?.sessionId ?? undefined;
      const read = session ? await this.deps.tokens(agent.provider, session) : undefined;
      if (!read || !session) return { ...(session ? { session } : {}), gap: 'unread' };
      const { model, ...all } = read;
      // What the compactions the plugin asked for used is theirs (their records, by id): the session's totals, and so every turn's baseline and
      // delta, are without it, whenever the turn is measured, so no turn absorbs a compaction that ran around it.
      const ids = this.compactionsOf(teamId, agent.id);
      let totals: Tokens = all;
      if (ids.length > 0 && this.deps.compactionUsage) {
        const used = await this.deps.compactionUsage(session, ids);
        if (!used) return { session, gap: 'unread' };
        totals = tokensSince(all, sumTokens(used));
        this.topUp(teamId, agent, session, used, model);
      }
      return { session, totals, ...(model ? { model } : {}) };
    } catch {
      return { gap: 'unread' };
    }
  }

  /**
   * The turn in the agent's timeline: its distinct tool calls and the sequence number of its first entry (the same however often it is
   * read, so it keys a turn that has no id). Both undefined when the timeline cannot be read (unknown, not zero).
   */
  private async timeline(paseo: PaseoApi, agentId: string, turnId: string | null): Promise<{ calls?: number; firstSeq?: number; prompt: TurnPrompt }> {
    try {
      const page = await withTimeout(paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true }), this.deps.readMs ?? 5_000);
      const calls = new Set<string>();
      let anonymous = 0;
      let firstSeq: number | undefined;
      let first: { type: string; text?: string } | undefined;
      for (const { item, seqStart, turnId: rowTurn } of page.entries as unknown as Array<{ item: { type: string; callId?: string; turnId?: string; text?: string }; seqStart?: number; turnId?: string }>) {
        const itsTurn = rowTurn ?? item.turnId;
        if (turnId && itsTurn && itsTurn !== turnId) continue;
        first ??= item;
        if (typeof seqStart === 'number' && (firstSeq === undefined || seqStart < firstSeq)) firstSeq = seqStart;
        if (item.type !== 'tool_call') continue;
        if (item.callId) calls.add(item.callId); else anonymous++;
      }
      // The turn's first entry says what started it: a typed prompt is a user_message. A window with nothing of this turn says nothing.
      const prompt: TurnPrompt = first ? { read: true, ...(first.type === 'user_message' ? { text: first.text ?? '' } : {}) } : { read: false };
      return { calls: calls.size + anonymous, ...(firstSeq === undefined ? {} : { firstSeq }), prompt };
    } catch (error) {
      this.log(`metrics: could not read the timeline of ${agentId}: ${(error as Error).message}`);
      return { prompt: { read: false } };
    }
  }

  /** Writes the `task.metrics` event of every finished task that has turns in the journal and no event yet. Never throws. */
  private reconcile(teamId: string): void {
    try {
      const events = this.deps.tasks.store.events(teamId);
      const folded = this.folded(teamId);
      for (const id of folded.tasks.keys()) {
        const mark = `${teamId}/${id}`;
        if (this.announced.has(mark)) continue;
        const task = this.deps.tasks.store.get(teamId, id);
        if (!task || !isTerminalState(task.status.state)) continue;
        if (!events.entries().some(e => e.name === 'task.metrics' && e.data.taskId === id)) {
          const usage = this.task(teamId, id);
          if (usage) events.append('task.metrics', { teamId, taskId: id, ...usage }, new Date(this.now()));
        }
        this.announced.add(mark);
      }
    } catch (error) {
      this.log(`metrics: could not log the figures of finished tasks: ${(error as Error).message}`);
    }
  }

  agent(teamId: string, label: string): AgentUsage | undefined {
    return this.folded(teamId).agents.get(label);
  }

  task(teamId: string, taskId: string): TaskUsage | undefined {
    const found = this.folded(teamId).tasks.get(taskId);
    if (!found) return undefined;
    const task = this.deps.tasks.store.get(teamId, taskId);
    const created = task ? Date.parse(teamMeta(task).createdAt) : NaN;
    const ended = task ? (isTerminalState(task.status.state) ? Date.parse(task.status.timestamp ?? '') : this.now()) : NaN;
    return { ...found, ...(created && ended >= created ? { elapsedMs: ended - created } : {}) };
  }
}

const tokenTotal = (t: Tokens) => t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
const duration = (ms: number) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)}h` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);
const count = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
const gapsText = (gaps: Record<string, number>) => Object.entries(gaps).map(([reason, n]) => `${plural(n, 'turn')}: ${reason === 'unread' ? 'tokens could not be read' : reason === 'no-baseline' ? 'no earlier reading' : `no token source for ${reason.replace('unsupported:', '')}`}`).join('; ');

/**
 * One line: `12m active · 4 turns · 80 tool calls · 1.2M tokens (in 5k, out 80k, cache read 1.1M, write 40k) · $3.20`, then what is
 * missing or estimated: `(2 turns shared with other tasks: estimates)`, `(tool calls unknown for 1 turn)`, `(gaps: ...)`.
 */
export function describeUsage(usage: Usage & { elapsedMs?: number }): string {
  const parts = [`${duration(usage.activeMs)} active${usage.timeUnknown ? ` (+${plural(usage.timeUnknown, 'turn')} unknown)` : ''}`, ...(usage.elapsedMs !== undefined ? [`${duration(usage.elapsedMs)} elapsed`] : []), plural(usage.turns, 'turn'), `${plural(usage.toolCalls, 'tool call')}${usage.toolCallsUnknown ? ` (+${plural(usage.toolCallsUnknown, 'turn')} unknown)` : ''}`];
  const t = usage.tokens;
  if (t) {
    const all = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
    parts.push(`${compact(all)} tokens (in ${compact(t.input)}, out ${compact(t.output)}${t.reasoning ? `, reasoning ${compact(t.reasoning)}` : ''}, cache read ${compact(t.cacheRead)}, write ${compact(t.cacheWrite)})`);
    if (t.cost) parts.push(`$${t.cost.toFixed(2)}${usage.estimatedUsd ? ` (of which $${usage.estimatedUsd.toFixed(2)} estimated from tokens)` : ''}`);
  } else {
    parts.push('tokens not available');
  }
  const unrecorded = (usage as { unrecordedTurns?: number }).unrecordedTurns;
  if (unrecorded) parts.push(`${plural(unrecorded, 'turn')} not recorded (no stable turn id): at least that much is missing${(usage as AgentUsage).unrecordedTokens ? `; they used ${compact(tokenTotal((usage as AgentUsage).unrecordedTokens!))} tokens, in no other figure` : ''}`);
  if (usage.gaps) parts.push(`missing tokens: ${gapsText(usage.gaps)}`);
  if (usage.sharedTurns) parts.push(`${plural(usage.sharedTurns, 'turn')} shared with other tasks: estimates`);
  return parts.join(' · ');
}
