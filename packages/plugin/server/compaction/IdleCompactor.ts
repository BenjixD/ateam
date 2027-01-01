// Compaction at idle: an always-on team's member or orchestrator that ends a turn with a large context is compacted right away,
// while the provider's prompt cache (about 5 minutes) is still warm. Otherwise the next wake, minutes or hours later, writes the whole
// history to the cache again at the cache-write price; the researcher found those cold calls were half of the pilot's spend.
//
// What it costs: a compaction is one model call (a summary of the history, on the model the session runs: opencode's compact request takes no
// other), so it adds a turn by nature, and the cold wake it saves is rewritten at the cache-write price. The turn is never hidden: it is a
// `compaction` turn in the metrics (autonomous, counted by the daily budget, also when it fails or times out) and `aoo status` shows what the
// compactions cost on their own line.
//
// Rules, each of them tested:
//   * only a team marked always-on, not ended, not paused, and not one whose definition opted out (`alwaysOn.compact: false`);
//   * only after a turn that completed, and only when the session's last prompt is above the team's threshold (`compactAt`, default 60000) and at
//     least `MIN_GROWTH` above what its latest compaction left (the first prompt after it: the fixed prompt, the summary and the kept tail), so that a
//     compaction leaves room to grow and never follows another at once, whatever it freed (see `triggerOf`);
//   * only when the whole team is idle: no task of the team is `submitted` or `working` (for anyone), and no other member's agent is running
//     or waits for a permission. This is read fresh after the slow reads and once more, synchronously, just before the request goes out;
//   * a turn that begins anywhere on the team while the checks run, or after them and before the request goes out, stops it too: the plugin counts
//     the turns that begin (`turnBegan`, also those of members on other hosts, which the watcher reports), the statuses are asked again at the
//     last moment, and a member whose status cannot be read is taken as busy (only an agent Paseo no longer has is gone);
//     the one turn start the compaction itself makes on the member's session (the daemon reports it as a turn of the member) is not counted,
//     unless a user message came to the session with it (then it was somebody's turn: the compaction is taken back);
//   * never mid-turn: the compaction is queued (opencode's `delivery: queue` waits for the session to finish what it is doing; it does not know
//     about the team, which is why the checks above are ours) and is not asked for while an earlier one of the session is running or after a
//     compaction that is newer than the last model call. What cannot be closed by looking beforehand: a status from another host is a snapshot and
//     a watcher event may be late, so no look reserves the team's idleness. The compaction is therefore watched while it runs, and a turn that begins on
//     the team meanwhile takes it back (cancelled while queued, interrupted once started, only while it is the session's running compaction; the cost so
//     far is recorded). A task sent in the few milliseconds after the request is delivered after the compaction (seconds), not mid-turn;
//   * just before the request, a resume note (resumeNote.ts: intent, progress, state, next step, key files, gotchas, from what the plugin records, no model
//     turn) is stored as an instruction entry of the session, which the compaction keeps, and taken out again (noteLedger.ts) once read, when no request goes out, when its member retires or the team ends;
//   * the compaction is a turn in the metrics (trigger `compaction`, counted as autonomous), with its own tokens and cost.
//   * a compaction that fails or does not finish in time three times in a row for one agent is told once (until one completes) in the inbox (a model, key or connection
//     problem that would otherwise be a silent loop of costly calls), and that agent is left alone for `COOLDOWN_MS`; the next try is the first again.
//     A compaction taken back because the team became busy is not a failure. One that completes clears the count.
// It never throws into the turn hooks: a failure is logged, and the member simply keeps its long context.
import type { PaseoApi } from '@getpaseo/client';
import { orchestratorOf, type Team } from '../model';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { baseProvider } from '../team/providers';
import { compactionOf } from '../team/alwaysOn';
import type { Identity } from '../team/identity';
import type { Teller } from '../inbox/tell';
import { type Abort, type Compact, type ContextSource, NotIdleError, type SessionContext, type PutInstruction } from './opencodeSession';
import type { NoteLedger } from './noteLedger';
import { RESUME_NOTE_KEY } from './resumeNote';

interface CompactorDeps {
  identity: Pick<Identity, 'lookup'>;
  /** The tasks of the team, to anyone (the task store). */
  openTasks: (teamId: string) => Array<{ status: { state: string } }>;
  context: ContextSource;
  compact: Compact;
  /** Takes a compaction back (cancels it while queued, interrupts it once running) when the team stops being idle while it is watched. */
  abort: Abort;
  record: (paseo: PaseoApi, agent: PluginHookAgent, compaction: { id: string; model?: string; session?: string; team?: { id: string; label: string }; activeMs?: number; status: 'completed' | 'failed' | 'timeout' }) => Promise<void>;
  /** The team as it is now (read fresh: it can change between the hook and the request): always-on, ended, paused, and who is on it. */
  team: (teamId: string) => Team | undefined;
  /** The API of the host an agent runs on (default: this daemon's). */
  apiOf?: (paseo: PaseoApi, serverId: string) => Promise<PaseoApi>;
  /** The resume note of a member (or `orchestrator`) of a team, as it stands now; stored in the session's instructions before the compaction is asked for. Absent: no note. */
  note?: (teamId: string, label: string) => string | undefined;
  putInstruction?: PutInstruction;
  /** Where the notes put are written down, so that each is taken out again (read by the session's next turn, a compaction that did not go ahead, a member retired, a team ended). */
  ledger?: NoteLedger;
  /** The compaction `id` of the agent's session was asked for: its usage is the compaction's own, not the next turn's (see Metrics). */
  requested?: (agent: PluginHookAgent, id: string, pending: { teamId: string; label: string; session: string }) => void;
  /** Where a run of failed compactions is told. */
  teller?: Pick<Teller, 'tell'>;
  log?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often, and for how long, the compaction is watched until it is done (default every 2 s for 3 minutes). */
  pollMs?: number;
  waitMs?: number;
}

/** A compaction is only asked for when the prompt has grown this far (tokens) beyond what the session's latest compaction left. */
export const MIN_GROWTH = 30_000;

/**
 * The prompt size (tokens) above which a session is compacted: the team's threshold, but never closer than `MIN_GROWTH` to what the session's
 * latest compaction left. The pilot orchestrator sat at 47-72k after each compaction, against a threshold of 60000, and compacted again within minutes.
 */
export function triggerOf(at: number, context: Pick<SessionContext, 'lastAfter'>): number {
  return context.lastAfter === undefined ? at : Math.max(at, context.lastAfter + MIN_GROWTH);
}

type CompactOutcome = 'compacted' | 'skipped' | 'failed';

/** A turn the plugin saw begin and never saw end is forgotten after this (a killed agent has no end). */
const STALE_MS = 30 * 60_000;
/** Failed or timed-out compactions in a row of one agent that are told, and how long the agent is then left alone. */
export const COMPACTION_FAILURES_TOLD = 3;
export const COOLDOWN_MS = 30 * 60_000;
const NOT_FOUND = /not found|unknown agent|no such/i;
const IN_PROGRESS = new Set(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING']);

export class IdleCompactor {
  private readonly inFlight = new Set<string>();
  /** Turns that began on a team, counted: a count that moved since a look at the team means somebody started working after it. */
  private readonly began = new Map<string, number>();
  /** The agents whose turn the plugin saw begin and not yet end, with when (a turn that never ends is forgotten after `STALE_MS`). */
  private readonly running = new Map<string, number>();
  /** The agents whose compaction is about to go out: the first turn start of such an agent is the compaction's own (Paseo sees the session turn busy), not work. */
  private readonly own = new Set<string>();
  /** The agents whose turn start was taken as the compaction's own: it is checked in the session that no user message came with it (see `stop`). */
  private readonly swallowed = new Set<string>();
  /** Compactions of an agent that failed in a row, and until when it is left alone once they reached the limit. */
  private readonly failing = new Map<string, { count: number; until?: number; told?: boolean }>();

  constructor(private readonly deps: CompactorDeps) {}

  /** `agent.turn.before`, or the start of a turn the watcher sees on another host: somebody on the team starts a turn. Synchronous; the compaction in the making sees it (and so does a request about to go out). */
  turnBegan(agent: Pick<PluginHookAgent, 'id' | 'metadata'>): void {
    try {
      const found = this.deps.identity.lookup(agent);
      if (!found) return;
      if (this.own.delete(agent.id)) { this.swallowed.add(agent.id); return; }
      this.began.set(found.team.id, (this.began.get(found.team.id) ?? 0) + 1);
      this.running.set(agent.id, (this.deps.now ?? Date.now)());
    } catch { /* a hook that only counts never breaks the turn */ }
  }

  /** A turn of an agent the plugin follows on another host ended (the hook runs only for this daemon's agents). */
  turnEnded(agent: Pick<PluginHookAgent, 'id'>): void {
    this.running.delete(agent.id);
  }

  /** `agent.turn.after`, after the turn is recorded. Resolves when the compaction (if any) is done and recorded. */
  async afterTurn(paseo: PaseoApi, agent: PluginHookAgent, outcome: 'completed' | 'failed' | 'canceled'): Promise<CompactOutcome> {
    const log = this.deps.log ?? (() => {});
    this.running.delete(agent.id);
    if (this.inFlight.has(agent.id)) return 'skipped';
    const found = this.deps.identity.lookup(agent);
    // A turn ended after a note was put: the session has read it (it is in the instructions of every call), so it is taken out now.
    // (On the way to a compaction this is done once the agent is marked in flight, so that a second turn end cannot slip in between.)
    if (outcome !== 'completed' || baseProvider(agent.provider) !== 'opencode' || !found) {
      if (found) await this.retryGone(found.team);
      if (found) await this.deps.ledger?.clearAgent(found.team.id, agent.id).catch(() => false);
      return 'skipped';
    }
    this.inFlight.add(agent.id);
    const teamId = found.team.id;
    let failure: 'failed' | 'timeout' | 'ok' | undefined;
    let id: string | undefined;
    let status: 'completed' | 'failed' | 'timeout' = 'failed';
    let model: string | undefined;
    let requested: string | undefined;
    const ran: { model?: string } = {};
    let started = 0;
    let stored = false;
    try {
      await this.retryGone(found.team);
      await this.deps.ledger?.clearAgent(teamId, agent.id).catch(() => false);
      // Cooling only holds back a new request: the note a turn has read is taken out above as for any agent.
      const cooling = this.failing.get(agent.id)?.until;
      if (cooling !== undefined) {
        if ((this.deps.now ?? Date.now)() < cooling) return 'skipped';
        this.failing.set(agent.id, { count: COMPACTION_FAILURES_TOLD - 1, told: true });
      }
      const seen = this.began.get(teamId) ?? 0;
      this.swallowed.delete(agent.id);
      if ((await this.busy(paseo, teamId, agent.id)) !== undefined) return 'skipped';
      const at = compactionOf(this.deps.team(found.team.id)!).at;
      const session = await this.sessionOf(paseo, agent);
      if (!session) return 'skipped';
      const before = await this.deps.context(session);
      const trigger = before?.promptTokens ? triggerOf(at, before) : at;
      if (!before?.promptTokens || before.promptTokens < trigger) return 'skipped';
      // A compaction newer than the last model call has already shrunk it (the next call has not been made yet), or is still running.
      if (before.compaction && (before.compaction.status === 'running' || before.compaction.seq > (before.assistantSeq ?? 0))) return 'skipped';
      // The reads above took time: look at the team again, and once more (without waiting) as the request is about to go out.
      if ((await this.busy(paseo, teamId, agent.id)) !== undefined) return 'skipped';
      stored = await this.storeNote(teamId, agent.id, found.label, session);
      started = (this.deps.now ?? Date.now)();
      // The last look: the other agents' statuses are asked again (they include a member on another host, whose turn the plugin only hears of
      // through its watch), then the records and the counted turn starts are read synchronously, and the request goes out right after.
      // The compaction is itself a turn of the session, which the daemon reports as a turn start of this agent right after the request: it must not
      // count as work that began on the team (it took the compaction back 107 ms after it went out). Marked in the same synchronous step as the guard's answer.
      const idle = async () => {
        const ok = (await this.busy(paseo, teamId, agent.id)) === undefined && this.quiet(teamId, seen, agent.id);
        if (ok) this.own.add(agent.id);
        return ok;
      };
      id = (await this.deps.compact(session, idle)).id;
      requested = session;
      this.deps.requested?.(agent, id, { teamId, label: found.label, session });
      log(`compaction: ${found.label} ended a turn with ${before.promptTokens} tokens of context (limit ${trigger}): compacting session ${session}`);
      // The statuses of other hosts are a snapshot and a watcher event may be late, so no look before the request can reserve the team's idleness:
      // the compaction is watched as it runs, and a turn that begins on the team meanwhile (seen by the watcher, or in a fresh status) takes it back.
      const stop = async () => (await this.busy(paseo, teamId, agent.id)) ?? (this.quiet(teamId, seen, agent.id) ? await this.userTurn(agent.id, session, before.userSeq) : 'a turn began on the team');
      const done = await this.waitFor(session, id, stop, ran);
      status = !done || 'timedOut' in done ? 'timeout' : 'stopped' in done ? 'failed' : done.status === 'failed' ? 'failed' : 'completed';
      model = (done && 'model' in done ? done.model : undefined) ?? ran.model;
      // A queued request that was cancelled never ran: the note put for it has nothing to carry over. Any other end (interrupted, gone, timed out) is not
      // known to be that, so the note stays until the member's next turn end reads it, or the sweep.
      if (done && 'cancelled' in done && done.cancelled) await this.deps.ledger?.clearAgent(teamId, agent.id).catch(() => false);
      failure = status === 'completed' ? 'ok' : done && 'stopped' in done ? undefined : status;
      if (status !== 'completed') log(`compaction: ${found.label}: the compaction ${done && 'stopped' in done ? `was taken back (${done.stopped})` : status === 'failed' ? 'failed' : 'did not finish in time'} (its cost so far is recorded)`);
      return status === 'completed' ? 'compacted' : 'failed';
    } catch (error) {
      // A request that did not go out (the last look found work, or it failed) leaves no reason for the note to stay.
      if (stored && !id) await this.deps.ledger?.clearAgent(teamId, agent.id).catch(() => false);
      if (error instanceof NotIdleError) return 'skipped';
      log(`compaction: ${found.label}: ${(error as Error).message}`);
      failure = 'failed';
      return 'failed';
    } finally {
      await this.settleFailures(agent.id, found.team, found.label, failure);
      this.inFlight.delete(agent.id);
      this.own.delete(agent.id);
      this.swallowed.delete(agent.id);
      // Asked for, so the model was called (or may have been): recorded whatever became of the wait, so the budget sees what it cost.
      if (id) await this.deps.record(paseo, agent, { id, status, ...(requested ? { session: requested } : {}), team: { id: teamId, label: found.label }, activeMs: Math.max(0, (this.deps.now ?? Date.now)() - started), ...(model ? { model } : {}) }).catch(error => log(`compaction: ${found.label}: could not record it: ${(error as Error).message}`));
    }
  }

  /**
   * The turn start taken as the compaction's own could be somebody's: a turn started on the session between the last look and the queued compaction
   * would be reported the same way. A turn of somebody has a user message in the session, the compaction has none, so one newer than the last
   * known before the request means work began on the session.
   */
  private async userTurn(agentId: string, session: string, before: number | undefined): Promise<string | undefined> {
    if (!this.swallowed.has(agentId)) return undefined;
    const now = (await this.deps.context(session))?.userSeq;
    return now !== undefined && now > (before ?? 0) ? 'a turn began on the session' : undefined;
  }

  /** Counts the compactions that failed in a row; at the limit the inbox is told once (what the last one said) and the agent is left alone for a while. */
  private async settleFailures(agentId: string, team: Team, label: string, result: 'failed' | 'timeout' | 'ok' | undefined): Promise<void> {
    if (!result) return;
    if (result === 'ok') { this.failing.delete(agentId); return; }
    const before = this.failing.get(agentId);
    const count = (before?.count ?? 0) + 1;
    if (count < COMPACTION_FAILURES_TOLD) { this.failing.set(agentId, { count }); return; }
    this.failing.set(agentId, { count, until: (this.deps.now ?? Date.now)() + COOLDOWN_MS, told: true });
    const log = this.deps.log ?? (() => {});
    log(`compaction: ${label}: ${count} failed in a row; left alone for ${COOLDOWN_MS / 60_000} minutes`);
    if (before?.told) return;
    try {
      await this.deps.teller?.tell({ team: team.id, name: team.name, kind: 'notice', title: `${label}: compaction ${result === 'timeout' ? 'timed out' : 'failed'} ${count} times in a row`, text: `Its context stays long (each wake costs more) and each try costs a model call. The plugin stops trying for ${COOLDOWN_MS / 60_000} minutes, then tries once more. A model, key or connection problem is the usual cause: \`ateam aoo status ${team.name}\`.` });
    } catch (error) {
      log(`compaction: ${label}: the notice could not be written: ${(error as Error).message}`);
    }
  }

  /** A removal that failed once for a member that is gone since (retired, archived by hand) is tried again at the next turn end of its team. */
  private async retryGone(team: Pick<Team, 'id' | 'members'>): Promise<void> {
    await this.deps.ledger?.clearInactive(team.id, new Set(team.members.map(m => m.agentId))).catch(() => false);
  }

  /** The resume note goes into the session's instructions, which a compaction keeps; a note that cannot be stored never stops the compaction. True when one may be there. */
  private async storeNote(teamId: string, agentId: string, label: string, session: string): Promise<boolean> {
    if (!this.deps.note || !this.deps.putInstruction) return false;
    try {
      const note = this.deps.note(teamId, label);
      if (!note) return false;
      // A note that cannot be written down could never be taken out again, so it is not put.
      const key = this.deps.ledger ? this.deps.ledger.record(teamId, agentId, label, session) : RESUME_NOTE_KEY;
      if (!key) throw new Error('the ledger of notes could not be written');
      try {
        // Behind the removals already asked for on this session, and ahead of the ones asked for after: the note is never put after its removal.
        const put = this.deps.putInstruction;
        await (this.deps.ledger ? this.deps.ledger.serial(session, () => put(session, key, note)) : put(session, key, note));
      } catch (error) {
        await this.deps.ledger?.clearAgent(teamId, agentId).catch(() => false);
        throw error;
      }
      return true;
    } catch (error) {
      (this.deps.log ?? (() => {}))(`compaction: ${label}: the resume note was not stored (${(error as Error).message})`);
      return false;
    }
  }

  /** Why the team is not idle (or may not be compacted), or undefined when it is: what a look at the team's records says. */
  private busySync(teamId: string): string | undefined {
    const team = this.deps.team(teamId);
    if (!team?.alwaysOn) return 'the team is not always-on';
    if (team.endedAt) return 'the team has ended';
    if (team.alwaysOn.pausedAt) return 'the team is paused';
    if (!compactionOf(team).enabled) return 'the definition opted out';
    const open = this.deps.openTasks(teamId).find(task => IN_PROGRESS.has(task.status.state));
    return open ? 'a task of the team is in progress' : undefined;
  }

  /** Nothing the plugin itself knows says the team is busy: records, no turn begun since `seen`, no other turn that has not ended. */
  private quiet(teamId: string, seen: number, selfId: string): boolean {
    return this.busySync(teamId) === undefined && (this.began.get(teamId) ?? 0) === seen && ![...this.running.keys()].some(running => running !== selfId && this.runningNow(running));
  }

  /** Whether the plugin saw this agent's turn begin, and not end, within `STALE_MS`. */
  private runningNow(agentId: string): boolean {
    const since = this.running.get(agentId);
    return since !== undefined && (this.deps.now ?? Date.now)() - since < STALE_MS;
  }

  /**
   * `busySync`, and what every other agent of the team is doing now (asked of Paseo, on the host it runs on): the members and the orchestrator,
   * which an adopted team keeps outside the roster. One that is running, still starting, waits for a permission, or whose status cannot be
   * read is busy; only an agent Paseo no longer has is gone. A turn the plugin saw begin and not end counts as running too.
   */
  private async busy(paseo: PaseoApi, teamId: string, selfId: string): Promise<string | undefined> {
    const reason = this.busySync(teamId);
    if (reason) return reason;
    const team = this.deps.team(teamId);
    const who = new Map<string, { label: string; serverId?: string }>();
    for (const member of team?.members ?? []) who.set(member.agentId, { label: member.label, serverId: member.serverId });
    const orchestrator = team ? orchestratorOf(team) : undefined;
    if (orchestrator && !who.has(orchestrator.agentId)) who.set(orchestrator.agentId, { label: 'the orchestrator', serverId: orchestrator.serverId });
    for (const [agentId, { label, serverId }] of who) {
      if (agentId === selfId) continue;
      if (this.runningNow(agentId)) return `${label} is in a turn`;
      try {
        const api = serverId && this.deps.apiOf ? await this.deps.apiOf(paseo, serverId) : paseo;
        const ref = api.agents.ref(agentId);
        await ref.refresh();
        if (ref.archivedAt || ref.status === 'closed') continue;
        if (ref.status !== 'idle' && ref.status !== 'error') return `${label} is not idle (${ref.status ?? 'status unknown'})`;
        if ((ref.pendingPermissions ?? []).length > 0) return `${label} waits for a permission`;
      } catch (error) {
        if (NOT_FOUND.test((error as Error).message)) continue;
        return `${label}'s status could not be read`;
      }
    }
    return undefined;
  }

  private async sessionOf(paseo: PaseoApi, agent: PluginHookAgent): Promise<string | undefined> {
    const ref = paseo.agents.ref(agent.id);
    if (!ref.runtimeInfo?.sessionId) await ref.refresh();
    return ref.runtimeInfo?.sessionId ?? undefined;
  }

  /** Waits until the compaction `id` ends. `stop` says why the team is no longer idle; then the compaction is taken back (and the abort asked again at the next look if it failed). */
  private async waitFor(session: string, id: string, stop: () => Promise<string | undefined>, ran: { model?: string }): Promise<{ status: string; model?: string } | { stopped: string; cancelled: boolean } | { timedOut: true }> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const now = this.deps.now ?? Date.now;
    const deadline = now() + (this.deps.waitMs ?? 180_000);
    const log = this.deps.log ?? (() => {});
    for (;;) {
      const current = (await this.deps.context(session))?.compaction;
      // The model it runs on is known as soon as it has started, so a compaction that never ends is still priced as itself.
      if (current?.id === id && current.model) ran.model = current.model;
      if (current?.id === id && current.status !== 'running') return current;
      const why = await stop();
      if (why) {
        try {
          const taken = await this.deps.abort(session, id, async () => { const latest = (await this.deps.context(session))?.compaction; return latest?.id === id && latest.status === 'running'; });
          return { stopped: why, cancelled: taken === 'cancelled' };
        } catch (error) {
          log(`compaction: could not take back the compaction of ${session} (${(error as Error).message}); trying again`);
        }
      }
      if (now() >= deadline) return { timedOut: true };
      await sleep(this.deps.pollMs ?? 2_000);
    }
  }
}
