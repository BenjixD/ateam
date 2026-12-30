// Members that die silently: an agent that is closed or errored, or that never picks up its task, while the roster still lists it as
// active (so resume_member refuses it and the task sits in `submitted`). The plugin notices (a sweep while a member holds open
// tasks, the close hook, a launch or resume that finds a dead record), reloads the agent, and when that does not bring it back
// replaces it with a fresh member of the same label that takes over its worktree and its open tasks. The orchestrator is told
// one short line ("replacing X with a new worker"); the details go to HISTORY.md and the log.
import { existsSync } from 'node:fs';
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { type CharterMember, charterMemberOf, isRemote, type RosterMember, type Team, type WorktreeInfo } from '../model';
import { resumeNote } from '../compaction';
import { teamMeta, type Task } from '../protocol';
import { ORCHESTRATOR_LABEL, sleep as defaultSleep } from '../shared';
import type { Teller } from '../inbox/tell';
import type { TaskService } from '../tasks';
import { markCharterMember } from '../teams/charter';
import { appendHistory, createMemberWorktree, explainWorktreeError, type Git, listWorktrees, planWorktree, realPath, runGit, worktreeBlocker, worktreeSource } from '../worktrees';
import type { AllowedModels } from '../models/allowed';
import { type LaunchInput, type LaunchOptions, type LaunchResult, memberProvider } from './launch';
import { clearFault, setFault } from './faultFile';
import { clearHung, setHung } from './hungFile';
import { census as takeCensus, HungWatch, type Run as CensusRun } from './census';
import { readTeamMeta } from './meta';
import { isBridgeError, modelUnavailable, faultText, providerFault, type ProviderFaultKind } from './providerFault';
import { exactProvider } from './providers';
import { Panes } from './panes';
import { HELD_PHRASE } from '../tasks/notices';
import type { RemoteSupport } from './remote';
import type { TeamStore } from './store';
import { TeamNotes } from './teamState';
import type { WindowManager } from './windows';

/** The brief of a member started fresh for unrelated work (reset_member): it says why, and that its work comes next as a task. */
const RESET_BRIEF = 'whose conversation was closed because new, unrelated work follows';
const RESET_TAIL = 'The orchestrator sends the new work next, as a task; answer it with task_update.';
const OPEN_TAIL = 'Your open tasks follow as a prompt; answer them with task_update.';
/** A task that is still `submitted` this long after it was sent to an agent that is not running was not picked up. */
const SILENT_MS = 5 * 60_000;
/** While a member holds open tasks, its agent is looked at this often. */
const SWEEP_MS = 60_000;
/** The first look after a task is sent: a member that is already dead is found before a peer waits on it. */
const FIRST_LOOK_MS = 15_000;
/** A task a worker sent to a peer is waited on, so it counts as unanswered sooner than the orchestrator's. */
const PEER_SILENT_MS = 2 * 60_000;
/** After a reload: how long the agent has to come back, and then to start on its tasks. */
const ALIVE_WITHIN_MS = 20_000;
const PICKUP_WITHIN_MS = 45_000;
const STEP_MS = 1_000;
/** An agent whose turn failed on a provider budget or quota is left alone this long, then once more; each further failure doubles it, up to the cap. */
const BLOCK_BACKOFF_MS = 30 * 60_000;
const BRIDGE_RETRY_MS = 10 * 60_000;
/** Reloads of a member whose model is unavailable before it is held back. */
const MODEL_RELOADS = 2;
/** Failed turns in a row on a fault that often passes before it is an outage that is told. */
const SOFT_FAILS = 3;
const BLOCK_BACKOFF_MAX_MS = 4 * 3_600_000;

const NOT_FOUND = /not found|unknown agent|no such/i;

export interface Problem {
  /** `blocked`: its provider refused the turns (budget, quota, rate limit); restarting it would only fail again, so it is not healed. */
  kind: 'dead' | 'silent' | 'blocked';
  reason: string;
  /** Workers whose tasks sit unanswered with it: their peer is down, and the orchestrator is told so. */
  waitedOnBy?: string[];
}

export interface HealthDeps {
  store: TeamStore;
  tasks: TaskService;
  windows: WindowManager;
  /** Tags the agents and opens the panes the user asks for; shared with the retirer. */
  panes?: Panes;
  remote?: RemoteSupport;
  /**
   * A dead member brought back the way resume_member brings back a retired one (Retirer.restore): its agent archived, then unarchived with its conversation, in its worktree on its branch.
   * Tried after a reload fails and before a fresh member is started; `undefined` means it did not work and nothing was changed.
   */
  restore?: (paseo: PaseoApi, team: Team, entry: RosterMember, why: string) => Promise<{ agentId: string; message: string; openTasks: string[] } | undefined>;
  /** Starts the member again (launchMember, with the deps of launch_member). */
  launch: (paseo: PaseoApi, team: Team, input: LaunchInput, options: LaunchOptions) => Promise<LaunchResult>;
  /** The user's allowed-models list. With one, a member that cannot start on its own model is not started on the provider's default instead (it keeps its model until the user changes it). */
  allowedModels?: () => AllowedModels;
  /** git for restoring a retired member's worktree (default: the real one). */
  git?: Git;
  /** Where an agent that cannot run (its provider's budget or quota is used up) is told to the user, once. */
  teller?: Pick<Teller, 'tell'>;
  /** Tells a model that is gone from its provider's catalog once for all the members on it (modelWatch.ts); without it each member's own outage is told. */
  modelWatch?: { memberFailed: (paseo: PaseoApi, team: Team, label: string) => Promise<boolean> };
  /** The member is being retired or resumed right now: leave it alone. */
  busy?: (teamId: string, label: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  schedule?: (fn: () => void, ms: number) => () => void;
  log?: (message: string) => void;
  silentMs?: number;
  /** How long an always-on member can show no sign of life with an orchestrator task open before it is healed (the `hungAfterMinutes` setting, default 20 min). */
  noSignOfLifeMs?: () => number | Promise<number>;
  peerSilentMs?: number;
  sweepMs?: number;
  firstLookMs?: number;
  aliveWithinMs?: number;
  pickupWithinMs?: number;
  /** The hung-member check (census.ts): the `ps` and `lsof` it reads, how long a turn runs before it is flagged, . Tests give a table. */
  censusRun?: CensusRun;
  hungAfterMs?: number;
}

/** Who decided a swap: the user asked for it (`user`), or the orchestrator did on a failure the plugin verified (`recovery`). It words the brief, the task hand-over and the history. */
export type ReplaceOrigin = 'user' | 'recovery' | 'reset';

export interface Revived {
  agentId: string;
  message: string;
  openTasks: string[];
  replaced: boolean;
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

const RESTORE_AGAIN_MS = 10 * 60_000;
/**
 * An always-on team's member this long without a sign of life the plugin can see (a call of any plugin tool, a task_update with progress included, a
 * turn start or end, a change Paseo shows) with a task from the orchestrator open is stuck, not slow: it is healed. Its own shell and Slack calls are not
 * seen (Paseo's `updatedAt` does not move during one), so the communicator's rules have it report progress at least every 10 minutes during long work.
 */
const HUNG_AFTER_MS = 20 * 60_000;
/** An always-on orchestrator's turn with no plugin tool call for this long is told to the user (G7): its own turns are legitimately longer than a member's, never below the member limit. */
const ORCHESTRATOR_QUIET_MS = 45 * 60_000;

export class Health {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly schedule: NonNullable<HealthDeps['schedule']>;
  private readonly log: (message: string) => void;
  private readonly panes: Panes;
  private readonly sweeps = new Map<string, { cancel: () => void; due: number }>();
  private readonly healing = new Set<string>();
  /** `<team>/<label>` -> the turn (agent and start) the orchestrator was told is too long. */
  private readonly longTold = new Map<string, string>();
  /** When each member's session was last archived and resumed: one that dies again soon after is replaced, not resumed in a loop. */
  private readonly restoredAt = new Map<string, number>();
  /** Members (by team and label: a replacement inherits it) whose last turns failed on a provider limit: until when they are left alone, how many failures in a row, and whether the user was told. */
  /** How many sweeps in a row found a member in error because its model is unavailable: a reload does not help, so after two the member is left alone for a while. */
  private readonly modelFaults = new Map<string, number>();
  /** Failed turns in a row on a fault that often passes (no connection, model unavailable), by member: the user is told at the third. */
  private readonly netStreak = new Map<string, number>();
  /** When a member was last reloaded for a bind conflict: an error text that stays on an agent is not a reason to reload it every sweep. */
  private readonly bridgeSeen = new Map<string, number>();
  private readonly blocked = new Map<string, { until: number; failures: number; message: string; kind: ProviderFaultKind; told: Set<ProviderFaultKind> }>();
  private readonly hung: HungWatch;
  /** The turn of an always-on orchestrator that is running, with the timer that looks at it again (by team and label). */
  private readonly orchestratorTurns = new Map<string, { startedAt: number; agentId: string; cancel: () => void }>();
  private paseo: PaseoApi | undefined;

  constructor(private readonly deps: HealthDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.schedule = deps.schedule ?? defaultSchedule;
    this.log = deps.log ?? (() => {});
    this.panes = deps.panes ?? new Panes({ store: deps.store, windows: deps.windows, log: this.log });
    this.hung = new HungWatch({
      now: this.now,
      census: takeCensus,
      ...(deps.censusRun ? { run: deps.censusRun } : {}),
      ...(deps.hungAfterMs !== undefined ? { afterMs: deps.hungAfterMs } : {}),
      log: message => this.log(message),
      tell: (who, line) => this.tellHung(who, line),
      cleared: (teamId, label) => this.clearHungRecord(teamId, label),
    });
  }

  private key(teamId: string, label: string): string {
    return `${teamId}/${label}`;
  }

  private async apiOf(paseo: PaseoApi, entry: RosterMember): Promise<PaseoApi> {
    return this.deps.remote ? this.deps.remote.hosts.apiFor(paseo, entry.serverId) : paseo;
  }

  /* ---- noticing ---- */

  /** A member was given work (or launched): its agent is looked at after a while, and again while it holds open tasks. No polling otherwise. */
  watch(paseo: PaseoApi, teamId: string, delayMs?: number): void {
    this.paseo = paseo;
    const wait = delayMs ?? this.deps.sweepMs ?? SWEEP_MS;
    const due = this.now() + wait;
    const planned = this.sweeps.get(teamId);
    // The earlier look wins: a send does not push a look that is due sooner further away.
    if (planned && planned.due <= due) return;
    planned?.cancel();
    this.sweeps.set(teamId, {
      due,
      cancel: this.schedule(() => {
        this.sweeps.delete(teamId);
        void this.sweep(teamId).catch(error => this.log(`health check of ${teamId} failed: ${(error as Error).message}`));
      }, wait),
    });
  }

  /** A task was sent: its assignee's agent is looked at soon (a dead one is found before a peer waits on it), then while it holds tasks. */
  taskSent(paseo: PaseoApi, teamId: string): void {
    this.watch(paseo, teamId, this.deps.firstLookMs ?? FIRST_LOOK_MS);
  }

  /**
   * A task could not be queued for `label` (a worker's task_send to a peer, or the orchestrator's): the agent is looked at now and, if it is
   * not working, reloaded or replaced like any dead member. A worker's peer is raised to the orchestrator as "peer unreachable".
   */
  async unreachable(paseo: PaseoApi, teamId: string, label: string, info: { from: string; taskId: string; reason: string }): Promise<void> {
    this.paseo = paseo;
    const team = this.deps.store.get(teamId);
    const entry = team?.members.find(m => m.label === label);
    if (!team || !entry || label === ORCHESTRATOR_LABEL || this.deps.busy?.(teamId, label) || this.healing.has(this.key(teamId, label))) return;
    if (info.from !== ORCHESTRATOR_LABEL) await this.tellOrchestrator(paseo, team, `[team] peer unreachable: ${label} (${info.from} could not send it ${info.taskId}). The plugin is checking it and brings it back or replaces it; ${info.from} was told to carry on.`);
    // The task just sent is `submitted`, so an idle agent that did not take it is silent at once; a running one is left to finish its turn.
    const problem = await this.inspect(paseo, teamId, entry, { silentMs: 0 });
    if (!problem || problem.kind === 'blocked') return;
    await this.heal(paseo, team, entry, problem).catch(error => this.log(`could not heal ${label}: ${(error as Error).message}`));
  }

  /** A note for the orchestrator that waits for its next tool call; an always-on orchestrator is woken for it (nobody types in its session). */
  private async tellOrchestrator(paseo: PaseoApi, team: Team, text: string): Promise<void> {
    if (team.alwaysOn) await this.deps.tasks.notifyOrchestrator(paseo, team, text).catch(error => this.log(`could not tell the orchestrator: ${(error as Error).message}`));
    else this.deps.tasks.noteOrchestrator(team, text);
  }

  /** `agent.close.after` for a member: closed by the plugin (retire), by the user, or it died. The next look is soon. */
  onClosed(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>): void {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || meta.label === ORCHESTRATOR_LABEL) return;
    this.watch(paseo, this.deps.store.idOf(meta.teamId), 5_000);
  }

  /**
   * `agent.turn.before` of an always-on orchestrator: its turn is looked at once it has gone `ORCHESTRATOR_QUIET_MS` without a plugin tool call. A turn that
   * hangs in the model's own retries (1-2 hours were seen) keeps Paseo saying `running`, so every schedule run fails against it and nothing else shows it.
   * Only the user is told, and the state shows it (`hung.json`); the orchestrator is not woken (it is the one stuck) and nothing is stopped.
   */
  turnBegan(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>): void {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || meta.label !== ORCHESTRATOR_LABEL) return;
    const teamId = this.deps.store.idOf(meta.teamId);
    if (!this.deps.store.get(teamId)?.alwaysOn) return;
    this.paseo = paseo;
    const key = this.key(teamId, ORCHESTRATOR_LABEL);
    this.orchestratorTurns.get(key)?.cancel();
    const turn = { startedAt: this.now(), agentId: agent.id, cancel: () => {} };
    this.orchestratorTurns.set(key, turn);
    this.lookAtOrchestrator(teamId, turn, ORCHESTRATOR_QUIET_MS);
  }

  /** `agent.turn.after` of the orchestrator, however the turn ended: the look is not needed, and a report that it may be hung is withdrawn. */
  turnOver(agent: Pick<PluginHookAgent, 'id' | 'metadata'>): void {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || meta.label !== ORCHESTRATOR_LABEL) return;
    const teamId = this.deps.store.idOf(meta.teamId);
    const key = this.key(teamId, ORCHESTRATOR_LABEL);
    const turn = this.orchestratorTurns.get(key);
    if (!turn) return;
    turn.cancel();
    this.orchestratorTurns.delete(key);
    this.clearHungRecord(teamId, ORCHESTRATOR_LABEL);
  }

  private lookAtOrchestrator(teamId: string, turn: { startedAt: number; agentId: string; cancel: () => void }, wait: number): void {
    turn.cancel = this.schedule(() => void this.checkOrchestratorTurn(teamId, turn).catch(error => this.log(`orchestrator turn check of ${teamId} failed: ${(error as Error).message}`)), Math.max(wait, 1000));
  }

  private async checkOrchestratorTurn(teamId: string, turn: { startedAt: number; agentId: string; cancel: () => void }): Promise<void> {
    const key = this.key(teamId, ORCHESTRATOR_LABEL);
    if (this.orchestratorTurns.get(key) !== turn) return;
    const paseo = this.paseo;
    const team = this.deps.store.get(teamId);
    if (!paseo || !team || team.endedAt || !team.alwaysOn || team.members.find(m => m.label === ORCHESTRATOR_LABEL)?.agentId !== turn.agentId) { this.orchestratorTurns.delete(key); return; }
    const ref = paseo.agents.ref(turn.agentId);
    await ref.refresh();
    if (this.orchestratorTurns.get(key) !== turn) return;
    if (ref.status !== 'running') { this.orchestratorTurns.delete(key); return; }
    const limit = Math.max((await this.deps.noSignOfLifeMs?.()) ?? HUNG_AFTER_MS, ORCHESTRATOR_QUIET_MS);
    // The turn may have ended (turnOver) or another begun while the two reads above were awaited: then there is nothing to report.
    if (this.orchestratorTurns.get(key) !== turn) return;
    const moved = Math.max(turn.startedAt, this.deps.tasks.lastActivityAt(turn.agentId) ?? 0, this.deps.tasks.lastToolCallAt(turn.agentId) ?? 0);
    const left = limit - (this.now() - moved);
    // A turn that waits for the user's yes is not hung, and one that called a tool lately is not quiet: looked at again when the quiet would be over.
    if (left > 0 || (ref.pendingPermissions ?? []).length > 0) { this.lookAtOrchestrator(teamId, turn, left > 0 ? left : limit); return; }
    const minutes = Math.round((this.now() - moved) / 60_000);
    const line = `The orchestrator of ${team.name} has been in one turn for ${minutes} minutes without a team tool call (since ${new Date(moved).toISOString().replace(/\.\d+Z$/, 'Z')}), and while it runs every scheduled run fails against it.`;
    try { setHung(this.deps.store.folder(teamId), { label: ORCHESTRATOR_LABEL, agentId: turn.agentId, turnStartedAt: Math.max(moved, Date.parse(ref.current()?.updatedAt ?? '') || 0), toldAt: this.now(), line }); } catch (error) { this.log(`orchestrator: could not record that it may be hung: ${(error as Error).message}`); }
    try {
      await this.deps.teller?.tell({ team: team.id, name: team.name, kind: 'notice', title: `${team.name}: the orchestrator may be hung`, text: `${line} Its model may be retrying (a lost connection, a provider that does not answer). Look at it with \`ateam aoo attach ${team.name}\`, or stop that turn with \`paseo agent stop ${turn.agentId.slice(0, 8)}\`; the plugin does neither on its own.` });
    } catch (error) {
      this.log(`orchestrator: could not tell the user it may be hung: ${(error as Error).message}`);
    }
  }

  /**
   * `agent.turn.after`: a failed turn whose error names a provider limit (budget, quota, credits, rate limit) or a refused account or key
   * (OpenRouter "User not found", 401, an invalid API key) puts the agent on a back-off: it is not reloaded or replaced while it lasts,
   * and the user and the orchestrator are told at once, once per member and kind of fault. A completed turn lifts it.
   */
  async turnEnded(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>, outcome: { kind: 'completed' | 'failed' | 'canceled'; message?: string }): Promise<void> {
    const meta = readTeamMeta(agent.metadata);
    if (!meta) return;
    const teamId = this.deps.store.idOf(meta.teamId);
    const key = this.blockKey(teamId, meta.label);
    if (outcome.kind === 'completed') {
      this.blocked.delete(key);
      this.modelFaults.delete(key);
      this.netStreak.delete(key);
      if (meta.label === ORCHESTRATOR_LABEL) clearFault(this.deps.store.folder(teamId));
    }
    if (outcome.kind !== 'failed') return;
    const fault = providerFault(outcome.message);
    const soft = fault?.kind === 'network' || fault?.kind === 'unavailable';
    if (!soft) this.netStreak.delete(key);
    if (!fault) return;
    // The fault is on record from the first failed turn (the state word and the watchdog read it); only the notice below waits for the third.
    if (meta.label === ORCHESTRATOR_LABEL) setFault(this.deps.store.folder(teamId), { agentId: agent.id, kind: fault.kind, message: fault.message, at: this.now() });
    // A lost connection passes, and a model that is unavailable often is only so until the server was restarted: only the third failed turn in a row is an outage worth the notice.
    if (soft) {
      const streak = (this.netStreak.get(key) ?? 0) + 1;
      this.netStreak.set(key, streak);
      if (streak < SOFT_FAILS) return;
    }
    this.paseo = paseo;
    await this.block({ agentId: agent.id, teamId, label: meta.label }, fault.message, fault.kind);
  }

  /** The model this member is held back for is offered again: the hold is lifted, so the next look restarts it (the 30 minutes stay for a limit and a refused sign-in). */
  liftModel(teamId: string, label: string): void {
    const key = this.blockKey(teamId, label);
    if (this.blocked.get(key)?.kind !== 'unavailable') return;
    this.blocked.delete(key);
    this.modelFaults.delete(key);
    this.netStreak.delete(key);
    const team = this.deps.store.get(teamId);
    if (team) this.history(team, `${label}: its model is offered again; the hold on it is lifted.`);
  }

  private blockKey(teamId: string, label: string): string {
    return `${teamId}/${label}`;
  }

  private blockedNow(teamId: string, label: string): { message: string } | undefined {
    const held = this.blocked.get(this.blockKey(teamId, label));
    return held && this.now() < held.until ? held : undefined;
  }

  private async block(who: { agentId: string; teamId: string; label: string }, message: string, kind: ProviderFaultKind = 'limit'): Promise<void> {
    const key = this.blockKey(who.teamId, who.label);
    const previous = this.blocked.get(key);
    // A failure inside the back-off is the same outage, not a longer one.
    const lasting = previous && this.now() < previous.until;
    const failures = lasting ? previous.failures : (previous?.failures ?? 0) + 1;
    const until = lasting ? previous.until : this.now() + Math.min(BLOCK_BACKOFF_MS * 2 ** (failures - 1), BLOCK_BACKOFF_MAX_MS);
    const told = previous?.told ?? new Set<ProviderFaultKind>();
    this.blocked.set(key, { until, failures, message, kind, told });
    if (told.has(kind)) return;
    const team = this.deps.store.get(who.teamId);
    if (!team) return;
    told.add(kind);
    // A model that is gone is one outage for every member on it: told once by the model watch, not once per member.
    if (kind === 'unavailable' && this.paseo && this.deps.modelWatch) {
      try {
        if (await this.deps.modelWatch.memberFailed(this.paseo, team, who.label)) {
          this.log(`${who.label}: its model is unavailable; told with the other members on it`);
          return;
        }
      } catch (error) {
        this.log(`${who.label}: could not ask whether its model is offered: ${(error as Error).message}`);
      }
    }
    const meta = { label: who.label };
    const minutes = Math.round((until - this.now()) / 60_000);
    this.log(`${meta.label}: its provider refused the turn (${message}); not restarting it for ${minutes} min`);
    const unavailable = kind === 'unavailable' || modelUnavailable(message);
    const offline = kind === 'network';
    const why = offline ? 'its model provider cannot be reached' : unavailable ? 'its model is unavailable' : kind === 'auth' ? 'its model provider does not accept the account or key' : 'its model provider refused the turn';
    const fix = offline ? 'The machine\'s connection is down or the provider is; it carries on by itself when the connection is back.' : unavailable ? 'Check that the model is still offered (and signed in), or change its model with amend_team.' : kind === 'auth' ? 'The user has to sign in to the provider again or fix its API key; or change the member\'s model with amend_team.' : 'Change its model with amend_team, or wait.';
    // The two deliveries start together and fail on their own: a send to the orchestrator that hangs must not hold back the user's notice.
    const toOrchestrator = async () => {
      if (meta.label === ORCHESTRATOR_LABEL) return;
      // At once when the orchestrator is idle, else in its next tool result; never only a note that nobody reads until it happens to call a task tool.
      const note = `[team] ${meta.label} cannot run: ${why} (${message}). The plugin does not restart it while that lasts (next look in ${minutes} min); the user gets an inbox notice. ${fix}`;
      try {
        if (this.paseo) await this.deps.tasks.notifyOrchestrator(this.paseo, team, note);
        else this.deps.tasks.noteOrchestrator(team, note);
      } catch (error) {
        this.log(`${meta.label}: could not tell the orchestrator about the provider fault: ${(error as Error).message}`);
      }
    };
    const toUser = async () => {
      try {
        await this.deps.teller?.tell({
          team: team.id,
          name: team.name,
          kind: 'notice',
          title: offline ? `${meta.label} cannot run: its model provider cannot be reached` : unavailable ? `${meta.label} cannot run: its model is unavailable` : kind === 'auth' ? `${meta.label} cannot run: provider sign-in or account error` : `${meta.label} cannot run: provider budget or quota`,
          text: `${meta.label} of ${team.name} failed its turn: ${message}. Restarting it would fail the same way, so the plugin stops restarting it (next try in ${minutes} min). ${offline ? 'Check the connection (DNS, VPN, network); it carries on by itself when it is back.' : unavailable ? 'Check that the model is still offered and its provider signed in, or switch the member\'s model.' : kind === 'auth' ? 'Sign in to the provider again or fix its API key (or the account), or switch the member\'s model.' : 'Raise the provider\'s budget or switch the member\'s model.'}`,
        });
      } catch (error) {
        this.log(`${meta.label}: could not tell the user about the provider limit: ${(error as Error).message}`);
      }
    };
    await Promise.all([toOrchestrator(), toUser()]);
  }

  private async sweep(teamId: string): Promise<void> {
    const paseo = this.paseo;
    const team = this.deps.store.get(teamId);
    if (!paseo || !team || team.endedAt) return;
    let again = false;
    let delay: number | undefined;
    for (const listed of team.members) {
      if (listed.label === ORCHESTRATOR_LABEL || this.deps.busy?.(teamId, listed.label)) continue;
      if (this.deps.tasks.openTasksOf(teamId, listed.label).length === 0) continue;
      again = true;
      const current = this.deps.store.get(teamId);
      const entry = current?.members.find(m => m.label === listed.label && m.agentId === listed.agentId);
      if (!current || !entry) continue;
      const problem = await this.inspect(paseo, teamId, entry);
      if (problem?.kind === 'blocked') {
        // Looked at again when the back-off ends, not every minute.
        const left = (this.blocked.get(this.blockKey(teamId, entry.label))?.until ?? this.now()) - this.now();
        delay = Math.max(delay ?? 0, Math.max(left, this.deps.sweepMs ?? SWEEP_MS));
        continue;
      }
      if (!problem) await this.checkHung(paseo, current, entry).catch(error => this.log(`${entry.label}: hung check failed: ${(error as Error).message}`));
      if (problem?.waitedOnBy?.length) await this.tellOrchestrator(paseo, current, `[team] peer unreachable: ${entry.label} (${problem.waitedOnBy.join(', ')} waits on it). The plugin is bringing it back or replacing it.`);
      if (!problem) await this.checkLongTurn(paseo, current, entry).catch(error => this.log(`${entry.label}: long-turn check failed: ${(error as Error).message}`));
      if (problem) await this.heal(paseo, current, entry, problem).catch(error => this.log(`could not heal ${entry.label}: ${(error as Error).message}`));
    }
    if (again) this.watch(paseo, teamId, delay);
  }

  /**
   * An always-on member that shows no sign of life the plugin can see for `hungAfterMinutes` (20 by default, never below 20) with a task from the
   * orchestrator open that was sent with the progress rule (every such task says: acknowledge it with a task_update at once, then report at least every
   * 10 minutes) and that the member has acknowledged. The clock starts at the latest of its turn's start, its last plugin tool call (a task_update with
   * progress included) and the acknowledgement, so a task still queued behind a running turn is never healed, and nothing fires before the first report
   * is due. A task sent without the rule (before the plugin started) is not counted. The member is healed like a silent one, once per turn: reloaded,
   * else restored, else replaced, and the open tasks are sent again with their briefs (G7 C12). Nobody is told; if nothing can bring it back the tasks are
   * held and the orchestrator is woken (`giveUp`). The orchestrator never does the member's work.
   */
  private async checkLongTurn(paseo: PaseoApi, team: Team, entry: RosterMember): Promise<void> {
    if (!team.alwaysOn || isRemote(team, entry)) return;
    // Only a task the member has acknowledged after it went out with the progress rule counts: a member is not healed for silence it was never told to
    // avoid, nor while the task may still wait in its queue behind a turn. A task sent before this plugin started has no record and is left alone until sent again.
    const mine = this.deps.tasks.openTasksOf(team.id, entry.label).filter(task => teamMeta(task).from === ORCHESTRATOR_LABEL && this.deps.tasks.watchedSince(task.id) !== undefined);
    if (mine.length === 0) return;
    const limit = (await this.deps.noSignOfLifeMs?.()) ?? HUNG_AFTER_MS;
    const ref = (await this.apiOf(paseo, entry)).agents.ref(entry.agentId);
    await ref.refresh();
    if (ref.status !== 'running' || (ref.pendingPermissions ?? []).length > 0) return;
    // Read last, with nothing awaited before the comparison: progress recorded while the setting or the agent was being read still counts.
    const started = Date.parse(ref.current()?.updatedAt ?? '');
    const moved = Math.max(Number.isNaN(started) ? 0 : started, this.deps.tasks.lastActivityAt(entry.agentId) ?? 0, this.deps.tasks.lastToolCallAt(entry.agentId) ?? 0, ...mine.map(task => this.deps.tasks.watchedSince(task.id) ?? 0));
    if (moved <= 0 || this.now() - moved < limit) return;
    const turn = `${entry.agentId}|${moved}`;
    const key = this.key(team.id, entry.label);
    if (this.longTold.get(key) === turn) return;
    this.longTold.set(key, turn);
    const hours = Math.round(((this.now() - moved) / 3_600_000) * 10) / 10;
    await this.heal(paseo, team, entry, { kind: 'silent', reason: `in one turn for ${hours} h with ${mine.map(task => task.id).join(', ')} open` });
  }

  /**
   * A member that is `running` and whose turn has gone on 30 minutes with no change is looked at: what runs under its worktree is told, once,
   * to the user and the orchestrator (census.ts). Nothing is stopped, reloaded or replaced. A member on another host has no worktree here to read.
   */
  private async checkHung(paseo: PaseoApi, team: Team, entry: RosterMember): Promise<void> {
    const worktree = entry.worktree?.path;
    if (!worktree || isRemote(team, entry)) return;
    const ref = (await this.apiOf(paseo, entry)).agents.ref(entry.agentId);
    const turnOf = async () => {
      await ref.refresh();
      const started = Date.parse(ref.current()?.updatedAt ?? '');
      const moved = Math.max(Number.isNaN(started) ? 0 : started, this.deps.tasks.lastActivityAt(entry.agentId) ?? 0);
      return { agentId: this.deps.store.get(team.id)?.members.find(m => m.label === entry.label)?.agentId ?? '', running: ref.status === 'running' && (ref.pendingPermissions ?? []).length === 0, turnStartedAt: moved > 0 ? moved : undefined };
    };
    const state = await turnOf();
    if (state.agentId !== entry.agentId) return;
    if (ref.status !== 'running') this.hung.ended(team.id, entry.label);
    await this.hung.check({ label: entry.label, teamId: team.id, agentId: entry.agentId, worktree }, state, turnOf);
  }

  private clearHungRecord(teamId: string, label: string): void {
    try { clearHung(this.deps.store.folder(teamId), label); } catch (error) { this.log(`${label}: could not clear its hung record: ${(error as Error).message}`); }
  }

  private async tellHung(who: { teamId: string; label: string; agentId: string; turnStartedAt: number }, line: string): Promise<void> {
    const { label } = who;
    const team = this.deps.store.get(who.teamId);
    if (!team) return;
    // The record first: team_state and `aoo status` read it, and they must show the member whatever happens to the notices.
    try { setHung(this.deps.store.folder(team.id), { label, agentId: who.agentId, turnStartedAt: who.turnStartedAt, toldAt: this.now(), line }); } catch (error) { this.log(`${label}: could not record that it may be hung: ${(error as Error).message}`); }
    if (this.paseo && team.alwaysOn) await this.deps.tasks.notifyOrchestrator(this.paseo, team, `[team] hung? ${line}`).catch(error => this.log(`${label}: could not tell the orchestrator it may be hung: ${(error as Error).message}`));
    else this.deps.tasks.noteOrchestrator(team, `[team] hung? ${line}`);
    try {
      await this.deps.teller?.tell({ team: team.id, name: team.name, kind: 'notice', title: `${label} may be hung`, text: `${line} Tell it, wait, or reload it; the plugin does nothing on its own.` });
    } catch (error) {
      this.log(`${label}: could not tell the user it may be hung: ${(error as Error).message}`);
    }
  }

  /**
   * Whether the member's agent is dead (closed, errored or deleted) or silent. Its real Paseo status decides: a `running` agent, or
   * one waiting for a permission, is alive however long its task has been open. Silent is an `idle` agent with a task `submitted`
   * for `silentMs` that has also done nothing for `silentMs`: no turn the plugin saw, and no change to the agent Paseo reports
   * (`updatedAt`). A member that works but never calls task_update is therefore not touched (its tasks also turn `working` by
   * themselves when its turn starts). A lookup that fails for another reason is no verdict.
   */
  async inspect(paseo: PaseoApi, teamId: string, entry: RosterMember, options: { silentMs?: number; ignoreBlock?: boolean } = {}): Promise<Problem | undefined> {
    let ref;
    try {
      ref = (await this.apiOf(paseo, entry)).agents.ref(entry.agentId);
      await ref.refresh();
    } catch (error) {
      return NOT_FOUND.test((error as Error).message) ? { kind: 'dead', reason: 'its agent no longer exists' } : undefined;
    }
    if (ref.archivedAt) return undefined;
    const status = ref.status;
    const error = ref.lastError ? ` (${String(ref.lastError)})` : '';
    if (status === 'closed') return { kind: 'dead', reason: `its agent is closed${error}` };
    // The first sight of the limit starts the back-off; once it has run out the member is restarted once, and a turn that fails the same way extends it (turnEnded).
    // A model that is unavailable stays so after a reload: the first two sightings are reloaded, the third is the same outage and is held back like a limit
    // (BLOCK_BACKOFF_MS, the user and the orchestrator told once) instead of a rebind of its tools every sweep.
    const failing = status === 'error' && ref.lastError != null && modelUnavailable(String(ref.lastError));
    const faults = this.blockKey(teamId, entry.label);
    if (!failing) this.modelFaults.delete(faults);
    else if (!options.ignoreBlock) this.modelFaults.set(faults, (this.modelFaults.get(faults) ?? 0) + 1);
    // A model that is unavailable is reloaded twice first (above), and a lost connection is told by turnEnded only (three turns in a row).
    const found = options.ignoreBlock || status !== 'error' || ref.lastError == null ? undefined : providerFault(String(ref.lastError));
    const seen = found?.kind === 'unavailable' || found?.kind === 'network' ? undefined : found;
    const fault = seen ?? (!options.ignoreBlock && status === 'error' && failing && (this.modelFaults.get(faults) ?? 0) > MODEL_RELOADS ? { kind: 'unavailable' as const, message: faultText(String(ref.lastError)) } : undefined);
    // A new kind of fault (a sign-in problem after a limit) is a new outage and is told once too; the same kind is not blocked again by a sweep.
    if (fault && this.blocked.get(this.blockKey(teamId, entry.label))?.kind !== fault.kind) await this.block({ agentId: entry.agentId, teamId, label: entry.label }, fault.message, fault.kind);
    const held = options.ignoreBlock ? undefined : this.blockedNow(teamId, entry.label);
    if (held) return { kind: 'blocked', reason: `its model provider refuses the turns (${held.message}); not restarted until the back-off ends` };
    // The tools of this agent could not be bound (the server holds another definition): it is reloaded once the server was restarted, not when its tasks have waited long enough.
    if (isBridgeError(ref.lastError == null ? undefined : String(ref.lastError)) && status !== 'running') {
      // An error text stays on the agent after a reload: one reload per BRIDGE_RETRY_MS, whether the agent is in error or idle, and nothing in between.
      if (this.now() - (this.bridgeSeen.get(faults) ?? -BRIDGE_RETRY_MS) < BRIDGE_RETRY_MS) return undefined;
      this.bridgeSeen.set(faults, this.now());
      return { kind: 'dead', reason: `its tools could not be bound to opencode${error}` };
    }
    if (status === 'error') return { kind: 'dead', reason: `its agent is in error${error}` };
    if (status === 'running' || (ref.pendingPermissions ?? []).length > 0) return undefined;
    const snapshot = Date.parse(ref.current()?.updatedAt ?? '');
    const active = Math.max(Number.isNaN(snapshot) ? 0 : snapshot, this.deps.tasks.lastActivityAt(entry.agentId) ?? 0);
    const idleFor = this.now() - active;
    const limit = (task: Task) => options.silentMs ?? (teamMeta(task).from === ORCHESTRATOR_LABEL ? this.deps.silentMs ?? SILENT_MS : this.deps.peerSilentMs ?? PEER_SILENT_MS);
    // A task `working` on an idle agent that has been quiet this long lost its turn: a turn that ends on its own is reminded and escalated by `turnAfter`
    // within a few minutes, so it never reaches this. The turn died with its server; the task is sent again, as a `submitted` one.
    // Only in an always-on team, whose members run short sweeps: a coder that commits for a long time between turns is a working member.
    const alwaysOn = Boolean(this.deps.store.get(teamId)?.alwaysOn);
    const stalled = (task: Task) => alwaysOn && task.status.state === 'TASK_STATE_WORKING' && teamMeta(task).from === ORCHESTRATOR_LABEL;
    const waiting = this.deps.tasks.openTasksOf(teamId, entry.label)
      .filter(task => (task.status.state === 'TASK_STATE_SUBMITTED' || stalled(task)) && idleFor >= limit(task) && this.now() - Date.parse(task.status.timestamp ?? '') >= limit(task));
    if (waiting.length === 0) return undefined;
    const peers = [...new Set(waiting.map(task => teamMeta(task).from).filter(from => from !== ORCHESTRATOR_LABEL))];
    return { kind: 'silent', reason: `${waiting.map(task => task.id).join(', ')} still ${waiting.every(task => task.status.state === 'TASK_STATE_SUBMITTED') ? 'submitted' : 'open with no turn running'} and its agent is not working${error}`, ...(peers.length ? { waitedOnBy: peers } : {}) };
  }

  /* ---- healing ---- */

  /**
   * `resume_member` or `launch_member` for a member the roster still lists: if its agent is dead it is brought back (or
   * replaced); a healthy member gives nothing back, and the caller refuses as before.
   */
  async revive(paseo: PaseoApi, team: Team, label: string): Promise<Revived | undefined> {
    this.paseo = paseo;
    const entry = team.members.find(m => m.label === label);
    if (!entry || label === ORCHESTRATOR_LABEL) return undefined;
    const problem = await this.inspect(paseo, team.id, entry, { ignoreBlock: true });
    return problem && problem.kind !== 'blocked' ? this.heal(paseo, team, entry, problem) : undefined;
  }

  async heal(paseo: PaseoApi, team: Team, entry: RosterMember, problem: Problem): Promise<Revived> {
    const label = entry.label;
    const key = this.key(team.id, label);
    if (this.healing.has(key)) throw new Error(`${label} is being brought back already.`);
    this.healing.add(key);
    try {
      this.log(`${label}: ${problem.reason}; reloading its agent`);
      const open = this.deps.tasks.openTasksOf(team.id, label);
      if (await this.reload(paseo, team, entry, open.length > 0)) {
        const handed = open.map(task => task.id);
        await this.panes.tag(paseo, team, entry).catch(error => this.log(`${label}: could not tag its agent: ${(error as Error).message}`));
        this.history(team, modelUnavailable(problem.reason) ? `${label}: ${problem.reason}; its agent was reloaded, but its model was unavailable: it is not known to work yet.` : `${label}: ${problem.reason}; its agent was reloaded and is working again.`);
        return { agentId: entry.agentId, message: `${label}'s agent was reloaded and is back${handed.length ? `; its open tasks were sent to it again: ${handed.join(', ')}` : ''}.`, openTasks: handed, replaced: false };
      }
      const restored = await this.restoreSession(paseo, team, entry, problem);
      if (restored) return restored;
      return await this.replace(paseo, team, entry, problem);
    } finally {
      this.healing.delete(key);
    }
  }

  /** Before any fresh member: the dead agent's own conversation and branch, archived and unarchived. A failure is logged and the replacement goes on as it always did. */
  private async restoreSession(paseo: PaseoApi, team: Team, entry: RosterMember, problem: Problem): Promise<Revived | undefined> {
    if (!this.deps.restore) return undefined;
    const label = entry.label;
    const key = `${team.id}:${label}`;
    const last = this.restoredAt.get(key);
    if (last !== undefined && this.now() - last < RESTORE_AGAIN_MS) return undefined;
    try {
      const back = await this.deps.restore(paseo, team, entry, problem.reason);
      if (!back) return undefined;
      this.restoredAt.set(key, this.now());
      this.history(team, `${label}: ${problem.reason}; its agent could not be reloaded, so its session was archived and resumed with its conversation and branch${back.openTasks.length ? `; open tasks handed back: ${back.openTasks.join(', ')}` : ''}.`);
      return { agentId: back.agentId, message: back.message, openTasks: back.openTasks, replaced: false };
    } catch (error) {
      this.log(`${label}: its session could not be resumed (${(error as Error).message}); starting a new member`);
      return undefined;
    }
  }

  /**
   * `amend_team`: replace a member's agent with a new one on request (a new model, a dead agent that should not be reloaded as it was). The same
   * replacement as for a dead member: the worktree and the open tasks move over, and the charter's settings (already amended) apply.
   * `strictModel`: the amend named a new model for this member (the user's decision): the charter's model or nothing, never the provider's default instead. Without it the member keeps exactly what it ran on. The orchestrator is not told: the caller reports.
   */
  async replaceNow(paseo: PaseoApi, team: Team, label: string, why: string, options: { strictModel?: boolean; origin?: ReplaceOrigin } = {}): Promise<Revived> {
    this.paseo = paseo;
    const entry = team.members.find(m => m.label === label);
    if (!entry && label !== ORCHESTRATOR_LABEL && charterMemberOf(team.charter, label)?.state === 'retired') return this.replaceRetired(paseo, team, label, why, options);
    if (!entry || label === ORCHESTRATOR_LABEL) throw new Error(`${label} has no agent on the team.`);
    if (this.deps.busy?.(team.id, label)) throw new Error(`${label} is being retired or resumed right now.`);
    const key = this.key(team.id, label);
    if (this.healing.has(key)) throw new Error(`${label} is being brought back already.`);
    this.healing.add(key);
    try {
      return await this.replace(paseo, team, entry, { kind: 'dead', reason: why }, { requested: options.origin === 'user' || options.origin === undefined, byOrchestrator: options.origin === 'recovery', reset: options.origin === 'reset', strictModel: options.strictModel });
    } finally {
      this.healing.delete(key);
    }
  }

  /**
   * A retired member replaced: it has no agent on the roster, only its charter entry (kept branch, saved session). A fresh agent
   * starts with the charter's settings (already amended), in the member's worktree (made again from its branch if the directory is
   * gone), and the open tasks move over. If it cannot start, the member is retired as it was, so resume_member still works.
   */
  private async replaceRetired(paseo: PaseoApi, team: Team, label: string, why: string, options: { strictModel?: boolean; origin?: ReplaceOrigin }): Promise<Revived> {
    const reset = options.origin === 'reset';
    const byUser = options.origin !== 'recovery' && !reset;
    const planned = charterMemberOf(team.charter, label)!;
    if (this.deps.busy?.(team.id, label)) throw new Error(`${label} is being retired or resumed right now.`);
    const key = this.key(team.id, label);
    if (this.healing.has(key)) throw new Error(`${label} is being brought back already.`);
    this.healing.add(key);
    let made: WorktreeInfo | undefined;
    try {
      const open = this.deps.tasks.openTasksOf(team.id, label).map(task => task.id);
      let worktree = planned.checkout;
      if (worktree && !existsSync(worktree.path) && !(planned.resume && isRemote(team, planned.resume))) {
        const plan = await planWorktree({ directory: worktree.repo, label, teamName: team.name, branch: worktree.branch }, this.deps.git ?? runGit);
        made = await createMemberWorktree(paseo, plan, { teamId: team.id, teamName: team.name, label, directory: worktree.repo });
        worktree = made;
      }
      const resume = planned.resume;
      const ran = !options.strictModel && resume ? await this.ranOn(paseo, resume, planned, reset ? this.charterModelFor(team, planned) : undefined) : undefined;
      if (!options.strictModel && resume && !ran) throw new Error(`${label} was not replaced: the model it ran on cannot be established (its agent is gone and none was recorded), and the plugin does not pick another for it: amend ${label} to the model it should run on.`);
      if (reset && this.deps.tasks.openTasksOf(team.id, label).length) return this.notReset(team, label, 'it got a task while it was being checked');
      this.deps.store.update(team.id, current => {
        if (!current.charter) return;
        markCharterMember(current.charter, label, 'planned');
        const member = current.charter.members.find(m => m.label === label);
        if (member) { if (ran) member.kept = { provider: ran.provider }; else delete member.kept; }
      });
      const brief = `You take over as ${label} from an earlier ${label} ${reset ? RESET_BRIEF : byUser ? 'that the user had replaced' : 'that had stopped'}.${worktree ? ' Its worktree and branch are yours now: run git log and git status first, and carry on from what is there.' : ''} ${reset ? RESET_TAIL : OPEN_TAIL}`;
      let launched: LaunchResult;
      try {
        launched = await this.deps.launch(paseo, this.deps.store.get(team.id)!, { member: label, brief: this.withResumeNote(brief, team, label, worktree) }, { ...(worktree ? { reuseWorktree: worktree } : {}), defaultModel: false, existing: !options.strictModel });
      } catch (error) {
        this.deps.store.update(team.id, current => { if (current.charter) { markCharterMember(current.charter, label, 'retired', resume); delete charterMemberOf(current.charter, label)!.kept; } });
        throw error;
      }
      made = undefined;
      let handed: string[] = [];
      if (open.length) {
        try {
          handed = await this.deps.tasks.welcomeBack(paseo, this.deps.store.get(team.id)!, label, `[team] You replace an earlier ${label}${byUser ? ' at the user\'s request' : ' that stopped working'}. Carry on with the tasks below.`, 'plugin-restart');
        } catch (error) {
          this.log(`${label}: could not hand over its tasks: ${(error as Error).message}`);
        }
      }
      const detail = `${label}: retired, ${reset ? 'started fresh for new work' : `replaced ${byUser ? 'at the user\'s request' : 'by the orchestrator'}`} (${why}); ${launched.agentId} started${worktree ? ` in ${worktree.path} on ${worktree.branch}` : ''}${handed.length ? `; tasks handed over: ${handed.join(', ')}` : ''}`;
      this.history(team, detail);
      this.log(detail);
      return { agentId: launched.agentId, message: `${label} was retired and now runs as a new worker (agent ${launched.agentId})${worktree ? `, working in ${worktree.path} on ${worktree.branch}` : ''}${handed.length ? `; its open tasks were handed over: ${handed.join(', ')}` : ''}.`, openTasks: handed, replaced: true };
    } finally {
      if (made?.workspaceId) await paseo.workspaces.archive(made.workspaceId).catch(() => undefined);
      this.healing.delete(key);
    }
  }

  /** Reloads the agent and checks it came back; with open tasks, sends them again and checks it started on them. */
  private async reload(paseo: PaseoApi, team: Team, entry: RosterMember, withTasks: boolean): Promise<boolean> {
    const ref = (await this.apiOf(paseo, entry)).agents.ref(entry.agentId);
    try {
      await ref.reload();
    } catch (error) {
      this.log(`${entry.label}: reload failed: ${(error as Error).message}`);
      return false;
    }
    if (!(await this.waitFor(ref, this.deps.aliveWithinMs ?? ALIVE_WITHIN_MS, () => ref.status === 'idle' || ref.status === 'running'))) return false;
    if (!withTasks) return true;
    try {
      await this.deps.tasks.welcomeBack(paseo, team, entry.label, '[team] The plugin restarted you because you were not picking up your tasks. Carry on with the tasks below.', 'plugin-restart');
    } catch (error) {
      this.log(`${entry.label}: could not send its tasks again: ${(error as Error).message}`);
      return false;
    }
    const submitted = () => this.deps.tasks.openTasksOf(team.id, entry.label).some(task => task.status.state === 'TASK_STATE_SUBMITTED');
    return this.waitFor(ref, this.deps.pickupWithinMs ?? PICKUP_WITHIN_MS, () => ref.status === 'running' || !submitted());
  }

  private async waitFor(ref: { refresh(): Promise<unknown> }, withinMs: number, done: () => boolean): Promise<boolean> {
    const steps = Math.max(1, Math.ceil(withinMs / STEP_MS));
    for (let step = 0; step < steps; step++) {
      try {
        await ref.refresh();
      } catch {
        // Looked at again on the next step.
      }
      if (done()) return true;
      await this.sleep(STEP_MS);
    }
    return false;
  }

  /**
   * The linked git worktree the member's agent works in, for a worktree member the roster has no worktree for (an adopted team): its main checkout is the
   * repository a fresh worktree is made from, and it is what a reset must not close over unsaved work. Undefined when the agent is not in a linked worktree.
   */
  private async worktreeOfAgent(paseo: PaseoApi, entry: RosterMember): Promise<WorktreeInfo | undefined> {
    try {
      const ref = (await this.apiOf(paseo, entry)).agents.ref(entry.agentId);
      await ref.refresh();
      return await this.worktreeAt(ref.cwd ?? undefined);
    } catch {
      return undefined;
    }
  }

  /**
   * The linked worktree a folder is in, with its main checkout. The agent may work in a folder inside its worktree: git names the worktree's top.
   * Undefined for a folder that is gone, is not in git, or is in the main checkout.
   */
  private async worktreeAt(cwd: string | undefined): Promise<WorktreeInfo | undefined> {
    try {
      if (!cwd || !existsSync(cwd)) return undefined;
      const git = this.deps.git ?? runGit;
      const top = await git(cwd, ['rev-parse', '--show-toplevel']);
      if (!top.ok || !top.stdout.trim()) return undefined;
      const listed = await listWorktrees(git, cwd);
      if (!('worktrees' in listed)) return undefined;
      const main = listed.worktrees.find(w => w.main);
      const here = listed.worktrees.find(w => w.path === realPath(top.stdout.trim()));
      return main && here && !here.main ? { path: here.path, branch: here.branch ?? 'HEAD', repo: main.path } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The member's own worktree when its agent does not work in one (it made its worktrees itself, from a team folder that is not a repository): the latest the
   * member named in its task updates that is still there. The ones that are gone say nothing, so an earlier one that exists is the answer.
   */
  private async worktreeOfTasks(team: Team, label: string): Promise<WorktreeInfo | undefined> {
    for (const path of this.deps.tasks.worktreesOf(team.id, label)) {
      const found = await this.worktreeAt(path);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * What a member that already exists is replaced on: the provider string its agent really ran on (Paseo, while the agent is still there),
   * else what the plugin recorded when it started (`launchedAs`, on the roster entry or its resume record), else what an earlier failed
   * replacement kept. Never the charter's or the provider's default model: when none of these gives a provider string with its model there
   * is no answer (`undefined`), whatever the provider, and the replacement stops. A bare provider name (`claude`) is no record of a model. A reset has one more
   * answer, the charter's model (`charterModelFor`).
   */
  /** A provider string that names its model (`opencode/anthropic/claude-sonnet-5-5`, `claude/claude-sonnet-4-6`): a bare `codex` lets the launcher pick one. */
  private async ranOn(paseo: PaseoApi, entry: { agentId: string; serverId: string; launchedAs?: string; provider?: string }, planned: CharterMember | undefined, charterFallback?: string): Promise<{ provider: string } | undefined> {
    try {
      const ref = (await this.apiOf(paseo, entry as RosterMember)).agents.ref(entry.agentId);
      await ref.refresh();
      const provider = ref.current()?.provider;
      if (typeof provider === 'string' && exactProvider(provider)) return { provider: provider.trim() };
    } catch {
      // The agent is gone: the records below are what is left.
    }
    const recorded = [entry.launchedAs, planned?.kept?.provider, charterFallback].find(exactProvider);
    return recorded ? { provider: recorded.trim() } : undefined;
  }

  /**
   * reset_member only: the member is started over on purpose, so when nothing records what it ran on (a member started before the plugin kept `launchedAs`, whose
   * closed agent no longer says) the charter's model is the answer, as at its first start. Every other replacement still stops rather than pick a model (D250).
   */
  private charterModelFor(team: Team, planned: CharterMember | undefined, entry?: { provider?: string }): string | undefined {
    if (!planned) return undefined;
    return memberProvider(planned, team.members.find(m => m.label === ORCHESTRATOR_LABEL)?.provider ?? entry?.provider);
  }

  /**
   * The brief with the resume note (the compaction's, for the member that replaces it: ids, states, the worktree it reuses, branch, team folder, PR number: no
   * recorded prose) after it, when the member has
   * a task or a record to name. A team with nothing recorded for it, or a note that cannot be built, gets the brief as it was: a swap never fails on the note.
   */
  private withResumeNote(brief: string, team: Team, label: string, worktree?: WorktreeInfo): string {
    try {
      const records = new TeamNotes(id => this.deps.store.folder(id)).read(team.id);
      const member = Object.hasOwn(records.members, label) ? records.members[label] : undefined;
      const tasks = this.deps.tasks.store.list(team.id);
      const named = tasks.some(task => teamMeta(task)?.to === label || teamMeta(task)?.from === label);
      if (!named && !member) return brief;
      const old = team.members.find(m => m.label === label);
      const roster = [...team.members.filter(m => m !== old), { ...old, label, worktree } as RosterMember];
      const note = resumeNote({ team: { ...team, members: roster }, label, tasks, records: { decisions: records.decisions, followUps: records.followUps, mergeOrder: records.mergeOrder, member }, folder: this.deps.store.folder(team.id), now: new Date(this.now()), occasion: 'for the member that replaces it' });
      return `${brief}\n\n${note}`;
    } catch (error) {
      this.log(`resume note for ${label} skipped: ${(error as Error).message}`);
      return brief;
    }
  }

  /**
   * A fresh member with the same label: the dead one leaves the roster (its agent is archived, its pane closed), the new one
   * starts in the same worktree with a brief saying to carry on from what is there, and the open tasks move over. If the
   * charter's model is what failed, it starts on the provider's default. When no member can be started, the tasks go to
   * `input-required`.
   */
  private async replace(paseo: PaseoApi, team: Team, entry: RosterMember, problem: Problem, options: { requested?: boolean; byOrchestrator?: boolean; reset?: boolean; strictModel?: boolean } = {}): Promise<Revived> {
    const label = entry.label;
    if (options.reset && isRemote(team, entry)) return this.notReset(team, label, `it runs on ${entry.host ?? entry.serverId}, where the plugin cannot start a new session`);
    if (isRemote(team, entry)) return this.giveUp(paseo, team, entry, problem, `it runs on ${entry.host ?? entry.serverId}, where the plugin cannot start a new member; launch ${label} again there`);

    // Read before anything is removed or archived: a list that cannot be read stops here, and what the old agent ran on is still to be asked.
    const planned = charterMemberOf(team.charter, label);
    const ran = options.strictModel ? undefined : await this.ranOn(paseo, entry, planned, options.reset ? this.charterModelFor(team, planned, entry) : undefined);
    if (options.reset && !ran) return this.notReset(team, label, 'the model it ran on cannot be established');
    if (!options.strictModel && !ran) return this.giveUp(paseo, team, entry, problem, `the model ${label} ran on cannot be established (its agent is gone and none was recorded), and the plugin does not pick another for it: amend ${label} to the model it should run on`);
    const open = this.deps.tasks.openTasksOf(team.id, label).map(task => task.id);
    const worktree = entry.worktree && existsSync(entry.worktree.path) ? entry.worktree : undefined;
    // A task that arrived while the reset was being checked: the member is not started over with work in hand. Nothing has changed yet.
    if (options.reset && open.length) return this.notReset(team, label, `it got a task (${open.join(', ')}) while it was being checked`);
    // The new session's worktree is planned before the old one is closed: a repository that cannot host it leaves the member as it is, not archived.
    let sourceRepo: string | undefined;
    if (options.reset && planned?.worktree && !worktree && !(planned.checkout && existsSync(planned.checkout.path))) {
      const found = (await this.worktreeOfAgent(paseo, entry)) ?? (await this.worktreeOfTasks(team, label));
      // A worktree the roster has no record of is still the member's: unpushed or uncommitted work in it stops the reset, as for a recorded one.
      const blocker = found ? await worktreeBlocker(found, { git: this.deps.git ?? runGit }) : undefined;
      if (blocker) return this.notReset(team, label, `its worktree ${found!.path} is not safe to start over from: ${blocker}`);
      if (!planned.repo && !team.charter?.repo && found) sourceRepo = found.repo;
      const source = sourceRepo ?? worktreeSource(planned, team.charter, team.directory);
      try {
        await planWorktree({ directory: source, label, teamName: team.name }, this.deps.git ?? runGit);
      } catch (error) {
        return this.notReset(team, label, explainWorktreeError(error, source, team.directory, label).message.replace(/\.$/, ''));
      }
    }
    // The planning was awaited: a task that arrived meanwhile is checked for again, with no await before the member leaves the roster.
    if (options.reset && this.deps.tasks.openTasksOf(team.id, label).length > open.length) return this.notReset(team, label, 'it got a task while its new worktree was being checked');
    this.deps.store.update(team.id, current => {
      current.members = current.members.filter(m => m.label !== label);
      if (current.charter) {
        markCharterMember(current.charter, label, 'planned');
        const member = current.charter.members.find(m => m.label === label);
        // The member exists: its replacement starts on what the old agent ran on, however often it is tried again (an amend that asked for a new model has the charter's).
        if (member) { if (ran) member.kept = { provider: ran.provider }; else delete member.kept; }
      }
    });
    await this.deps.windows.close(entry.agentId, entry.paneSessionId).catch(() => undefined);
    const archiveError = await (await this.apiOf(paseo, entry)).agents.ref(entry.agentId).archive().then(() => undefined, error => error as Error);
    // An agent Paseo does not know is gone already (as when retiring): there is nothing to roll back to.
    if (options.reset && archiveError && !/unknown agent/i.test(archiveError.message)) {
      // The old agent is still running: it goes back on the roster, and nothing else has started.
      this.deps.store.update(team.id, current => {
        if (!current.members.some(m => m.label === label)) current.members.push({ ...entry, paneSessionId: undefined });
        if (current.charter) markCharterMember(current.charter, label, 'active', undefined, entry);
      });
      return this.notReset(team, label, `its old session could not be archived (${archiveError.message})`);
    }

    const brief = `You take over as ${label} from an earlier ${label} ${options.reset ? RESET_BRIEF : options.requested ? 'that the user had replaced' : 'whose agent stopped working'}.${worktree ? ' Its worktree and branch are yours now: run git log and git status first, and carry on from what is there.' : ''} ${options.reset ? RESET_TAIL : OPEN_TAIL}`;
    let launched: LaunchResult | undefined;
    const failures: string[] = [];
    // One attempt, on the model the member has: no automatic path falls back to the provider's default model (D250).
    try {
      launched = await this.deps.launch(paseo, this.deps.store.get(team.id)!, { member: label, brief: this.withResumeNote(brief, team, label, worktree) }, { ...(worktree ? { reuseWorktree: worktree } : {}), ...(sourceRepo ? { worktreeRepo: sourceRepo } : {}), defaultModel: false, existing: !options.strictModel });
    } catch (error) {
      failures.push((error as Error).message);
    }
    if (!launched && options.reset) {
      // The old session is archived and nothing replaced it: the member is retired as it was, so resume_member brings its conversation back.
      this.deps.store.update(team.id, current => {
        if (current.charter) markCharterMember(current.charter, label, 'retired', { serverId: entry.serverId, agentId: entry.agentId, ...(entry.launchedAs ? { launchedAs: entry.launchedAs } : {}), ...(entry.worktree ? { branch: entry.worktree.branch } : {}), retiredAt: new Date(this.now()).toISOString() });
      });
      return this.notReset(team, label, `${failures[failures.length - 1] ?? 'it could not be started'}; its earlier session is archived, resume_member brings it back`);
    }
    if (!launched) return this.giveUp(paseo, team, entry, problem, failures[failures.length - 1] ?? 'it could not be started');

    let handed: string[] = [];
    if (open.length) {
      try {
        handed = await this.deps.tasks.welcomeBack(paseo, this.deps.store.get(team.id)!, label, `[team] You replace an earlier ${label}${options.requested ? ' at the user\'s request' : ' that stopped working'}. Carry on with the tasks below.`, 'plugin-restart');
      } catch (error) {
        this.log(`${label}: could not hand over its tasks: ${(error as Error).message}`);
      }
    }
    const detail = `${label}: ${problem.reason}; ${options.requested || options.reset ? '' : options.byOrchestrator ? 'replaced by the orchestrator after the plugin verified it; ' : 'its agent could not be reloaded, so '}${launched.agentId} replaced ${entry.agentId}${worktree ? ` (same worktree ${worktree.path})` : ''}${handed.length ? `; tasks handed over: ${handed.join(', ')}` : ''}${failures.length ? `; the first start failed: ${failures[0]}` : ''}.`;
    this.history(team, detail);
    this.log(detail);
    // What the user hears: this line only. The reason is in HISTORY.md.
    // An always-on team recovers quietly (G7 C12): the replacement is in HISTORY.md, nobody is woken or told to tell the user.
    if (!options.requested && !options.byOrchestrator && !options.reset && !team.alwaysOn) await this.deps.tasks.notifyOrchestrator(paseo, this.deps.store.get(team.id) ?? team, `[team] Replacing ${label} with a new worker${handed.length ? `; its tasks (${handed.join(', ')}) moved over` : ''}. Tell the user only that, no details.`);
    return { agentId: launched.agentId, message: `${label} was replaced with a new worker (agent ${launched.agentId})${handed.length ? `; its open tasks were handed over: ${handed.join(', ')}` : ''}.`, openTasks: handed, replaced: true };
  }

  /** A reset that did not happen: the reason goes to the caller of reset_member and to HISTORY.md, and no one is told (the orchestrator's call returned it). */
  private notReset(team: Team, label: string, why: string): never {
    this.history(team, `${label}: not reset: ${why}.`);
    throw new Error(`${label} was not reset: ${why}.`);
  }

  /** No member could be started: the open tasks are `input-required` with the reason, and the orchestrator is told in one line. */
  private async giveUp(paseo: PaseoApi, team: Team, entry: RosterMember, problem: Problem, why: string): Promise<never> {
    const label = entry.label;
    const held = await this.deps.tasks.holdOpenTasks(paseo, team, label, `${label} stopped (${problem.reason}) and ${HELD_PHRASE}: ${why}. Fix that and launch_member ${label} again (without a task), then task_reply this task so it carries on under the same id; or task_cancel.`);
    this.history(team, `${label}: ${problem.reason}; it could not be replaced: ${why}.`);
    await this.deps.tasks.notifyOrchestrator(paseo, this.deps.store.get(team.id) ?? team, `[team] ${label} stopped and no new worker could be started${held.length ? `; its tasks (${held.join(', ')}) wait for you: launch_member ${label} again, then task_reply each so ${label} carries on` : ''}: ${why}.`);
    throw new Error(`${label} stopped (${problem.reason}) and could not be replaced: ${why}.`);
  }

  private history(team: Team, line: string): void {
    try {
      appendHistory(this.deps.store.folder(team.id), team.name, line, new Date(this.now()));
    } catch (error) {
      this.log(`could not write the history line: ${(error as Error).message}`);
    }
  }
}
