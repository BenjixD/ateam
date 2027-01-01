import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { CursorStore } from './CursorStore';
import { describeLinks, isAdopted, isRemote, linksOf, orchestratorMember, type RosterMember, type Team } from '../model';
import { type Args, ORCHESTRATOR_LABEL, sleep, str, textOrFile, truncate } from '../shared';
import {
  isInterruptedState, isTerminalState, type MemberRef, type Task, TASK_STATE_NAMES, type TaskOrigin, type TaskState, type TaskStateName,
  TEAM_EXTENSION_URI, teamMeta, type TeamArtifactMeta, toTaskState, toTaskStateName, UPDATE_STATES,
} from '../protocol';
import { Identity } from '../team/identity';
import { readTeamMeta } from '../team/meta';
import type { TeamStore } from '../team/store';
import { buildAgentCard, buildAgentCards } from './agentCard';
import { UpdateBox, updatesText } from './UpdateBox';
import { NoticeBox } from './NoticeBox';
import { digest, isTeamNotice, TIDY_NOTICE } from './NoticeBox';
import { carriesRule, noticePrompt } from './notices';
import { type PluginTurn, Presence } from './Presence';
import { type MessageContent, TaskStore } from './TaskStore';
import { WakeState } from './WakeState';
import { TaskWaiter } from './TaskWaiter';
import type { Caller } from './types';
import { assigneeLabels, decodePageToken, encodePageToken, optionalCount, toArtifactInput } from './taskArgs';
import { taskView } from './views';

/** States that need a message (the question, the result, the reason), and whose change the sender must act on. */
const MESSAGE_STATES: readonly TaskStateName[] = ['input-required', 'auth-required', 'completed', 'failed', 'rejected'];

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

/** Queues `text` as a prompt for `target`, as coming from `source` (never interrupting its running turn). */
export type Deliver = (paseo: PaseoApi, target: RosterMember, text: string, source?: MemberRef) => Promise<void>;

export const queueDelivery: Deliver = async (paseo, target, text, source) => {
  await paseo.agents.ref(target.agentId).send(text, {
    activeTurnBehavior: 'queue',
    ...(source ? { sourceAgentId: source.agentId, sourceAgentServerId: source.serverId } : {}),
  });
};

/**
 * When the orchestrator that is the user's own session is woken about task updates from its members. The plugin sends it one queued prompt,
 * batched over `debounceMs`, only once it has been idle for `minIdleMs` and not sooner than `minGapMs` after the last wake. Nothing
 * runs while nothing changed: a timer exists only while there are task updates the orchestrator has not read.
 */
type WakeMode = 'idle' | 'notify' | 'off';

export interface WakeOptions {
  /**
   * `wakeOrchestrator` in the plugin settings. `idle`: the orchestrator is prompted (the prompt is a visible user message: neither
   * Paseo nor opencode lets a plugin hide it). `notify`: only the user is notified, no prompt and no tokens; the orchestrator reads
   * the task updates at the user's next message or its next task tool call. `off`: nothing. Default: `idle`.
   */
  mode?: () => WakeMode | Promise<WakeMode>;
  /** Shows the user a notification (Paseo's, with the orchestrator's agent as the target): the `notify` mode. */
  notify?: (note: { teamId: string; agentId: string; title: string; body: string; key: string }) => Promise<void>;
  debounceMs?: number;
  minIdleMs?: number;
  minGapMs?: number;
  /** A timer that does not keep the process alive. Default: `setTimeout`. */
  setTimer?: (run: () => void, ms: number) => unknown;
}

/** The origin of what a prompt is about: autonomous if any of its tasks is, else asked if any says so; absent: none is known. */
const originOfTasks = (tasks: Task[]): TaskOrigin | undefined => {
  const origins = tasks.map(task => teamMeta(task)?.origin);
  return origins.includes('autonomous') ? 'autonomous' : origins.includes('asked') ? 'asked' : undefined;
};

export interface TaskServiceDeps {
  store: TaskStore;
  teams: TeamStore;
  /** Who a caller is (team/identity.ts). Default: one over `teams`. */
  identity?: Identity;
  /** What waits for an orchestrator that is the user's own session. Default: in memory. */
  notices?: NoticeBox;
  deliver?: Deliver;
  updates?: UpdateBox;
  presence?: Presence;
  now?: () => number;
  wake?: WakeOptions;
  /** What survives a restart of the daemon about the wake. Default: in memory. */
  wakeState?: WakeState;
  /** Where each member's task_wait ended, so a wait without a cursor resumes there (default: in memory only). */
  cursors?: CursorStore;
  /** A member's task became completed (`message` is its result): the retire policy listens. */
  onCompleted?: (event: { team: Team; label: string; taskId: string; message: string }) => void;
  /** A task was created: the names listen (what the assignee is doing now, and what the sender is). `text` is the brief. */
  /** Who the turn the agent is in now is for (see `TaskOrigin`): a task it sends inherits it. Absent: tasks have no origin. */
  originOf?: (agentId: string) => Promise<TaskOrigin | undefined>;
  onSent?: (event: { paseo: PaseoApi; team: Team; from: Caller; to: string; text: string }) => void;
  /** A task could not be queued for its assignee (its agent is gone or refuses messages): health.ts raises it and brings the member back. */
  onUnreachable?: (event: { paseo: PaseoApi; team: Team; from: string; to: string; taskId: string; reason: string }) => void;
  sleep?: (ms: number) => Promise<void>;
  /** How often task_wait looks at the event log. Default 250. */
  pollMs?: number;
  log?: (message: string) => void;
}

/** The key of one member of one team, in the maps and sets that track members. */
const memberKey = (teamId: string, label: string) => `${teamId}/${label}`;

const isOpen = (state: TaskState) => !isTerminalState(state);

const WAKE_DEBOUNCE_MS = 20_000;
const WAKE_MIN_IDLE_MS = 30_000;
const WAKE_MIN_GAP_MS = 60_000;
/** After this many wakes that could not be queued in a row the plugin stops trying until there is a new task update. */
const WAKE_MAX_FAILURES = 5;
/** The warning `flush` gives when a prompt could not be queued. */
const UNREACHABLE = /could not be reached/;
/** How much of a silent member's last words the orchestrator is shown. */
const LAST_WORDS_MAX = 300;

/** The user steering a member is noted for the orchestrator at most this often per member. */
const STEER_NOTE_EVERY_MS = 30 * 60_000;

interface SendResult {
  taskId?: string;
  to: string;
  error?: string;
  warning?: string;
}

/**
 * The task rules, in the plugin process: who may do what to a task, what each member is told and when, paging. The tools
 * and the turn hooks both call it; it is the only writer of tasks. The caller is a member of a team (see Caller), never
 * named by the call's arguments.
 */
export class TaskService {
  readonly store: TaskStore;
  readonly updates: UpdateBox;
  readonly presence: Presence;
  private readonly teams: TeamStore;
  private readonly identity: Identity;
  private readonly notices: NoticeBox;
  private readonly deliver: Deliver;
  private readonly waiter: TaskWaiter;
  private readonly now: () => number;
  private readonly steerNoted = new Map<string, number>();
  private readonly log: (message: string) => void;
  private readonly onCompleted?: TaskServiceDeps['onCompleted'];
  private readonly onSent?: TaskServiceDeps['onSent'];
  private readonly originOf?: TaskServiceDeps['originOf'];
  private readonly onUnreachable?: TaskServiceDeps['onUnreachable'];
  /** Open tasks already reminded about: id -> the status timestamp of the reminder. */
  /** Tasks the plugin moved to `working` when the member's turn began: id -> the status timestamp it set. Such a task is still one the member has not touched. */
  private readonly autoWorking = new Map<string, string>();
  private readonly reminded = new Map<string, { timestamp: string; at: number }>();
  private readonly wakeState: WakeState;
  private readonly wakeOptions: WakeOptions;
  /** Team id -> the pending wake timer. */
  private readonly wakeTimers = new Map<string, unknown>();
  private readonly wakeFailures = new Map<string, number>();
  /** Task ids the user was notified about in `notify` mode, so each task update is announced once. */
  private readonly notified = new Map<string, Set<string>>();
  private readonly wakePaseo = new Map<string, PaseoApi>();
  /** `<team>:<notice>` the user was notified about in `notify` mode, so each notice is announced once. */
  private readonly noticesToldToUser = new Set<string>();
  private wakesResumed = false;
  /** `<team>/<label>` of members being launched: their first turn is the plugin's, not the user's. */
  private readonly launching = new Set<string>();

  constructor(deps: TaskServiceDeps) {
    this.store = deps.store;
    this.teams = deps.teams;
    this.identity = deps.identity ?? new Identity({ store: deps.teams, log: deps.log });
    this.notices = deps.notices ?? new NoticeBox();
    this.deliver = deps.deliver ?? queueDelivery;
    this.updates = deps.updates ?? new UpdateBox();
    this.presence = deps.presence ?? new Presence();
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.onCompleted = deps.onCompleted;
    this.onSent = deps.onSent;
    this.originOf = deps.originOf;
    this.onUnreachable = deps.onUnreachable;
    this.wakeState = deps.wakeState ?? new WakeState();
    this.wakeOptions = deps.wake ?? {};
    this.waiter = new TaskWaiter({
      store: this.store,
      readTask: (caller, taskId) => this.readTask(caller, taskId),
      now: this.now,
      sleep: deps.sleep ?? sleep,
      pollMs: deps.pollMs ?? 250,
      cursors: deps.cursors,
    });
  }

  /**
   * The member a tool call comes from, found from what the team recorded about the calling agent (team/identity.ts): its metadata
   * only says which team to look in. Throws if the agent is not on a recorded team, or is not who its metadata says.
   */
  async caller(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>): Promise<Caller> {
    const principal = await this.identity.resolve(paseo, agent, { verifySession: true });
    if (principal) {
      this.presence.toolCalled(agent.id, this.now());
      return { team: principal.team, label: principal.label, agentId: agent.id };
    }
    const meta = readTeamMeta(agent.metadata);
    if (!meta) throw new Error('You are not a member of a team, so you can not use the team tools.');
    if (!this.teams.get(this.teams.idOf(meta.teamId))) throw new Error(`Team ${meta.teamId} is not recorded yet; try again in a moment.`);
    throw new Error(`You are not ${meta.label} on team ${meta.teamId}: the team has no agent with that label that is you, so you can not use the team tools.`);
  }

  /** The roster entry of a member; the orchestrator is found from the team's recorded identity, not from its label. */
  private memberOf(team: Team, label: string): RosterMember | undefined {
    return label === ORCHESTRATOR_LABEL ? orchestratorMember(team) : team.members.find(m => m.label === label);
  }

  private refOf(team: Team, label: string): MemberRef | undefined {
    const member = this.memberOf(team, label);
    return member ? { serverId: member.serverId, agentId: member.agentId } : undefined;
  }

  private loadTask(caller: Caller, taskId: string): Task {
    const task = this.store.get(caller.team.id, taskId);
    if (!task) throw new Error(`TaskNotFoundError: no task ${taskId} in team ${caller.team.id}.`);
    return task;
  }

  /** True for the orchestrator, the sender and the assignee of the task. */
  canSee(caller: Caller, task: Task): boolean {
    const meta = teamMeta(task);
    return caller.label === ORCHESTRATOR_LABEL || caller.label === meta.from || caller.label === meta.to;
  }

  /** The task, if it exists and `caller` may read it: the sender, the assignee or the orchestrator. */
  readTask(caller: Caller, taskId: string): Task {
    const task = this.loadTask(caller, taskId);
    if (!this.canSee(caller, task)) throw new Error(`Not allowed: ${taskId} is between ${teamMeta(task).from} and ${teamMeta(task).to}; only they and the orchestrator may read it.`);
    return task;
  }

  /** The tasks `caller` has read: whatever changed for it so far is no longer unread. */
  private markRead(caller: Caller, taskIds: string[]): void {
    if (!taskIds.length) return;
    this.updates.markRead(caller.team.id, caller.label, taskIds);
    if (caller.label === ORCHESTRATOR_LABEL && isAdopted(caller.team)) this.wakeState.setPending(caller.team.id, this.updates.unread(caller.team.id, ORCHESTRATOR_LABEL).map(item => item.taskId));
  }

  /** Whether the caller is allowed to hand a task to `assignee`, and why not. */
  assigneeProblem(caller: Caller, assignee: string): string | undefined {
    const { team } = caller;
    if (assignee === caller.label) return `You can't send a task to yourself (${assignee}).`;
    if (!this.memberOf(team, assignee)) {
      const planned = team.charter?.members.find(m => m.label === assignee);
      if (planned) return `${assignee} is on the charter but not started${caller.label === ORCHESTRATOR_LABEL ? ': start it with launch_member first' : '; ask the orchestrator to start it'}.`;
      return `${assignee} is not a member of team ${team.name}.`;
    }
    return this.linkProblem(caller, assignee);
  }

  /**
   * Workers don't hand work to each other. In a team with a charter, a worker may task_send only the orchestrator, the
   * members it checks or that check it, and its `talks-to` pairs (`linksOf`). A team without a charter has no links to
   * check against, so it is unrestricted. Replies and updates on a task are not sends, so they never come here.
   */
  private linkProblem(caller: Caller, assignee: string): string | undefined {
    const { charter } = caller.team;
    if (!charter || caller.label === ORCHESTRATOR_LABEL || assignee === ORCHESTRATOR_LABEL) return undefined;
    if (linksOf(charter, caller.label).includes(assignee)) return undefined;
    return `You may send tasks only to ${describeLinks(charter, caller.label)}, not to ${assignee}. Send it to the orchestrator; it decides who does it.`;
  }

  /**
   * task_send: one task per (assignee, message), each answered with `{ taskId, to }` or `{ to, error }`. `to` is a label
   * or a list of them with `message` (or `messageFile`); `messages` is one `{ to, message }` per recipient.
   */
  async sendMany(paseo: PaseoApi, caller: Caller, args: Args): Promise<SendResult[]> {
    const entries: Array<{ to: string; message: string }> = [];
    const seen = new Set<string>();
    const add = (to: string[], message: string) => {
      for (const label of to) {
        const key = JSON.stringify([label, message]);
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ to: label, message });
      }
    };
    if (args.messages !== undefined && args.messages !== null) {
      if (!Array.isArray(args.messages)) throw new Error('messages must be an array of { to, message }');
      args.messages.forEach((raw, i) => {
        const entry = raw as Args | null;
        if (!entry || typeof entry !== 'object') throw new Error(`messages[${i}] must be an object with to and message`);
        const to = assigneeLabels(entry.to);
        if (to.length === 0) throw new Error(`messages[${i}].to is required: a member label, or a list of them`);
        add(to, textOrFile(entry, 'message', { prefix: `messages[${i}].`, required: true })!);
      });
    }
    const single = assigneeLabels(args.to);
    if (single.length > 0) add(single, textOrFile(args, 'message', { required: true })!);
    if (entries.length === 0) throw new Error('to is required: a member label, or a list of them (or pass messages: [{ to, message }])');

    const contextId = str(args.contextId, 'contextId');
    return Promise.all(entries.map(({ to, message }) => this.sendOne(paseo, caller, to, message, contextId)));
  }

  /** Creates one task from `caller` for `assignee` and queues it as a prompt. No `taskId` in the result means it was not created. */
  async sendOne(paseo: PaseoApi, caller: Caller, assignee: string, message: MessageContent, contextId?: string): Promise<SendResult> {
    const problem = this.assigneeProblem(caller, assignee);
    if (problem) return { to: assignee, error: problem };
    let task: Task;
    let origin: TaskOrigin | undefined;
    try { origin = await this.originOf?.(caller.agentId); } catch (error) { this.log(`could not tell what the turn of ${caller.label} is for: ${(error as Error).message}`); }
    // The roster may have changed while the origin was awaited (a member replaced or reset in between): the task goes to the agent that is there now, or not at all.
    const current = this.teams.get(caller.team.id) ?? caller.team;
    const changed = this.assigneeProblem({ ...caller, team: current }, assignee);
    if (changed) return { to: assignee, error: changed };
    try {
      task = this.store.create(caller.team.id, {
        from: caller.label,
        to: assignee,
        fromRef: this.refOf(caller.team, caller.label),
        toRef: this.refOf(current, assignee),
        message,
        ...(contextId ? { contextId } : {}),
        ...(origin ? { origin } : {}),
      });
    } catch (error) {
      return { to: assignee, error: (error as Error).message };
    }
    this.updates.notify(caller.team.id, assignee, task.id);
    try {
      this.onSent?.({ paseo, team: caller.team, from: caller, to: assignee, text: typeof message === 'string' ? message : message.map(part => part.text ?? '').join('\n') });
    } catch (error) {
      this.log(`naming after task ${task.id} failed: ${(error as Error).message}`);
    }
    let warning = await this.tell(paseo, current, assignee, { immediate: true });
    if (warning && UNREACHABLE.test(warning)) {
      try {
        this.onUnreachable?.({ paseo, team: caller.team, from: caller.label, to: assignee, taskId: task.id, reason: warning });
      } catch (error) {
        this.log(`could not raise ${assignee} as unreachable: ${(error as Error).message}`);
      }
      // A worker does not stall on a peer that is down, and does not route around it: the orchestrator has it and the task is kept.
      if (caller.label !== ORCHESTRATOR_LABEL) warning = `${assignee} is unreachable right now. The plugin has told the orchestrator and is bringing it back; ${task.id} is kept and will be delivered. Do not work around it: carry on with your other work, or task_wait for ${task.id}.`;
    }
    return { taskId: task.id, to: assignee, ...(warning ? { warning } : {}) };
  }

  /**
   * Tells `label` about what it has unread. A waiting member gets it in its task_wait result; a running one at the end of
   * its turn, unless `immediate` (new work for it: the prompt is queued behind the running turn). Returns a warning when
   * the prompt could not be queued; the task is kept and the member is pointed at it after its next turn.
   */
  private async tell(paseo: PaseoApi, team: Team, label: string, { immediate }: { immediate: boolean }): Promise<string | undefined> {
    const member = this.memberOf(team, label);
    if (!member) return `${label} is not running, so it was not told; the task is kept.`;
    if (this.passive(team, label)) {
      this.scheduleWake(paseo, team);
      return undefined;
    }
    if (this.presence.isWaiting(member.agentId)) return undefined;
    if (!immediate && this.presence.isRunning(member.agentId)) return undefined;
    return this.flush(paseo, team, label, member);
  }

  /** The user's own session is never sent a prompt from here: it reads what is waiting in its next task_wait or task tool result (NoticeBox), or is woken by `wakeNow` once it is idle. */
  private passive(team: Team, label: string): boolean {
    return label === ORCHESTRATOR_LABEL && isAdopted(team);
  }

  /** Notes the tasks that went to `label` with the progress rule in their prompt, at this moment: the watchdog heals only for those (`Health.checkLongTurn`). */
  private recordRule(team: Team, label: string, tasks: Task[], whole: boolean): void {
    for (const task of tasks) if (carriesRule(label, task, whole, Boolean(team.alwaysOn))) this.presence.ruleSent(task.id, this.now());
  }

  /** Since when the watchdog may watch the task (ms since the epoch): when its member first answered it after it went out with the progress rule. Absent: not yet. */
  watchedSince(taskId: string): number | undefined {
    return this.presence.watchedSince(taskId);
  }

  /** Queues one prompt with everything `label` has unread, and marks it read. */
  private async flush(paseo: PaseoApi, team: Team, label: string, member: RosterMember): Promise<string | undefined> {
    const unread = this.updates.unread(team.id, label);
    const tasks = unread.map(item => this.store.get(team.id, item.taskId)).filter((t): t is Task => Boolean(t));
    if (tasks.length === 0) return undefined;
    const remote = isRemote(team, member);
    const text = noticePrompt(label, tasks, { report: Boolean(team.alwaysOn) });
    const others = new Set(tasks.map(t => (teamMeta(t).from === label ? teamMeta(t).to : teamMeta(t).from)));
    // A member on another host does not know the sender's agent, so the prompt is not attributed to it.
    const source = others.size === 1 && !remote ? this.refOf(team, [...others][0]) : undefined;
    this.presence.expectTurn(member.agentId, 'task', originOfTasks(tasks));
    try {
      await this.deliver(paseo, member, text, source);
    } catch (error) {
      const message = (error as Error).message;
      this.log(`could not queue a prompt for ${label}: ${message}`);
      return `${label} could not be reached (${message}); the task is kept.`;
    }
    this.recordRule(team, label, tasks, false);
    const ids = tasks.map(t => t.id);
    this.updates.markRead(team.id, label, ids);
    this.updates.pushed(team.id, label, ids);
    return undefined;
  }

  /** task_get: the task as `taskView`, if `caller` may read it. */
  get(caller: Caller, args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const task = this.readTask(caller, taskId);
    this.markRead(caller, [taskId]);
    return taskView(task, optionalCount(args.historyLength, 'historyLength'));
  }

  /** task_list, as A2A ListTasks: the tasks the caller may see, newest update first, one page at a time. */
  list(caller: Caller, args: Args) {
    const contextId = str(args.contextId, 'contextId');
    const from = str(args.from, 'from');
    const to = str(args.to, 'to');
    const rawState = str(args.state, 'state');
    if (rawState !== undefined && !TASK_STATE_NAMES.includes(rawState as TaskStateName)) throw new Error(`state must be one of ${TASK_STATE_NAMES.join(', ')}`);
    const after = str(args.statusTimestampAfter, 'statusTimestampAfter');
    if (after !== undefined && Number.isNaN(Date.parse(after))) throw new Error('statusTimestampAfter must be an ISO 8601 timestamp, e.g. 2026-12-05T10:00:00Z');

    let pageSize = DEFAULT_PAGE_SIZE;
    if (args.pageSize !== undefined && args.pageSize !== null) {
      pageSize = Number(args.pageSize);
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw new Error(`pageSize must be a whole number from 1 to ${MAX_PAGE_SIZE}`);
    }
    const historyLength = optionalCount(args.historyLength, 'historyLength');
    const includeArtifacts = args.includeArtifacts === true;
    const pageToken = str(args.pageToken, 'pageToken');
    const token = pageToken === undefined ? undefined : decodePageToken(pageToken);

    const matching = this.store.list(caller.team.id, {
      ...(contextId ? { contextId } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(rawState ? { states: [toTaskState(rawState as TaskStateName)] } : {}),
      ...(after ? { statusTimestampAfter: after } : {}),
    }).filter(t => this.canSee(caller, t));

    let start = 0;
    if (token) {
      const seenAt = matching.findIndex(t => t.id === token.lastId);
      start = Math.max(token.offset, seenAt + 1);
    }
    const page = matching.slice(start, start + pageSize);
    const end = start + page.length;
    this.markRead(caller, page.map(t => t.id));
    return {
      tasks: page.map(t => {
        const { artifacts, ...view } = taskView(t, historyLength);
        return includeArtifacts ? { ...view, artifacts } : view;
      }),
      nextPageToken: end < matching.length ? encodePageToken(end, page[page.length - 1].id) : '',
      pageSize,
      totalSize: matching.length,
    };
  }

  /** task_update: the assignee's state, message and artifacts; the sender is told when it must act. */
  async update(paseo: PaseoApi, caller: Caller, args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const task = this.loadTask(caller, taskId);
    const meta = teamMeta(task);
    if (caller.label !== meta.to) throw new Error(`Not allowed: only the assignee (${meta.to}) can update ${taskId}.`);
    if (!isOpen(task.status.state)) throw new Error(`UnsupportedOperationError: ${taskId} is already ${toTaskStateName(task.status.state)}; a finished task can't be updated.`);

    const rawState = str(args.state, 'state');
    if (rawState !== undefined && !UPDATE_STATES.includes(rawState as TaskStateName)) {
      throw new Error(`state must be one of ${UPDATE_STATES.join(', ')}`);
    }
    const state = rawState as TaskStateName | undefined;
    const message = str(args.message, 'message');
    if (state && MESSAGE_STATES.includes(state) && !message) {
      throw new Error(`state ${state} needs a message: ${state === 'input-required' || state === 'auth-required' ? 'the question' : state === 'completed' ? 'the one-sentence result' : 'the reason'}.`);
    }
    if (args.artifacts !== undefined && !Array.isArray(args.artifacts)) throw new Error('artifacts must be an array');
    const artifacts = (args.artifacts as unknown[] | undefined)?.map(toArtifactInput);
    if (!state && !message && !artifacts?.length) throw new Error('Nothing to update: pass state, message or artifacts.');

    const updated = this.store.update(caller.team.id, taskId, {
      by: caller.label,
      ...(state ? { state: toTaskState(state) } : {}),
      ...(message ? { message } : {}),
      ...(artifacts?.length ? { artifacts } : {}),
    });
    // The assignee has just seen everything the task holds.
    this.markRead(caller, [taskId]);
    this.presence.ruleAcknowledged(taskId, this.now());
    const result: Record<string, unknown> = { taskId, state: toTaskStateName(updated.status.state) };
    if (state && MESSAGE_STATES.includes(state)) {
      this.updates.notify(caller.team.id, meta.from, taskId);
      const warning = await this.tell(paseo, caller.team, meta.from, { immediate: false });
      if (warning) result.warning = warning;
    }
    if (state === 'completed') {
      try {
        this.onCompleted?.({ team: caller.team, label: caller.label, taskId, message: message ?? '' });
      } catch (error) {
        this.log(`could not note the completion of ${taskId}: ${(error as Error).message}`);
      }
    }
    return result;
  }

  /** task_reply: adds `message` to an open task as its sender or the orchestrator, and queues it for the assignee. */
  async reply(paseo: PaseoApi, caller: Caller, args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const message = textOrFile(args, 'message', { required: true })!;
    const task = this.loadTask(caller, taskId);
    const meta = teamMeta(task);
    if (caller.label !== meta.from && caller.label !== ORCHESTRATOR_LABEL) throw new Error(`Not allowed: only the sender (${meta.from}) or the orchestrator can reply to ${taskId}.`);
    if (caller.label === meta.to) throw new Error(`You are the assignee of ${taskId}; task_reply is for its sender. Answer with task_update (state: completed, message: the answer).`);
    if (!isOpen(task.status.state)) throw new Error(`UnsupportedOperationError: ${taskId} is already ${toTaskStateName(task.status.state)}; send a new task instead.`);
    const updated = this.store.update(caller.team.id, taskId, {
      by: caller.label,
      message,
      ...(isInterruptedState(task.status.state) ? { state: toTaskState('working') } : {}),
    });
    this.updates.notify(caller.team.id, meta.to, taskId);
    const warning = await this.tell(paseo, caller.team, meta.to, { immediate: true });
    return { taskId, state: toTaskStateName(updated.status.state), ...(warning ? { warning } : {}) };
  }

  /** task_cancel: cancels an open task as its sender or the orchestrator, and tells the assignee to stop. */
  async cancel(paseo: PaseoApi, caller: Caller, args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const reason = str(args.reason, 'reason');
    const task = this.loadTask(caller, taskId);
    const meta = teamMeta(task);
    if (caller.label !== meta.from && caller.label !== ORCHESTRATOR_LABEL) throw new Error(`Not allowed: only the sender (${meta.from}) or the orchestrator can cancel ${taskId}.`);
    if (!isOpen(task.status.state)) throw new Error(`TaskNotCancelableError: ${taskId} is already ${toTaskStateName(task.status.state)}.`);
    const updated = this.store.update(caller.team.id, taskId, {
      by: caller.label,
      state: toTaskState('canceled'),
      ...(reason ? { message: reason } : {}),
    });
    this.updates.notify(caller.team.id, meta.to, taskId);
    const warning = await this.tell(paseo, caller.team, meta.to, { immediate: true });
    return { taskId, state: toTaskStateName(updated.status.state), ...(warning ? { warning } : {}) };
  }

  /** task_wait: updates to the tasks the caller sent or was assigned (the orchestrator: all), or on `taskIds`. */
  async wait(caller: Caller, args: Args, signal?: AbortSignal) {
    this.presence.waitStarted(caller.agentId);
    try {
      // Notices already waiting for the orchestrator are task updates: it gets them now rather than after the whole wait.
      const waiting = caller.label === ORCHESTRATOR_LABEL && this.notices.pending(caller.team.id).length > 0;
      const result = await this.waiter.wait(caller, waiting ? { ...args, timeoutSeconds: 0 } : args, signal);
      this.markRead(caller, result.changed.map(task => task.id));
      const notes = this.drainNotes(caller);
      return notes.length ? { ...result, notes } : result;
    } finally {
      this.presence.waitEnded(caller.agentId);
    }
  }

  openTasksOf(teamId: string, label: string): Task[] {
    return this.store.list(teamId, { to: label }).filter(task => isOpen(task.status.state));
  }

  /**
   * The folders the member named as its worktree in task updates (the `worktree` artifact), the latest reported first: where it has worked, whether or not
   * they are still there. By when each was reported, not by when its task last changed.
   */
  worktreesOf(teamId: string, label: string): string[] {
    const reported: Array<{ path: string; at: number }> = [];
    for (const task of this.store.list(teamId, { to: label })) {
      for (const artifact of [...(task.artifacts ?? [])].reverse()) {
        const path = artifact.name === 'worktree' ? artifact.parts.map(part => part.text ?? '').join('').trim() : '';
        if (path) reported.push({ path, at: Date.parse((artifact.metadata?.[TEAM_EXTENSION_URI] as TeamArtifactMeta | undefined)?.at ?? '') || 0 });
      }
    }
    reported.sort((a, b) => b.at - a.at);
    return [...new Set(reported.map(item => item.path))];
  }

  /** Cancels the open tasks assigned to `label` (it is leaving the team) and tells their senders. Returns the task ids. */
  async cancelOpenTasks(paseo: PaseoApi, team: Team, label: string, reason: string): Promise<string[]> {
    const open = this.openTasksOf(team.id, label);
    for (const task of open) {
      this.store.update(team.id, task.id, { by: ORCHESTRATOR_LABEL, state: toTaskState('canceled'), message: reason });
      const sender = teamMeta(task).from;
      this.updates.notify(team.id, sender, task.id);
      const warning = await this.tell(paseo, team, sender, { immediate: false });
      if (warning) this.log(warning);
    }
    return open.map(task => task.id);
  }

  /**
   * A task for a member that is about to start (launch_member `task`): created from the orchestrator and marked as told, because its text goes in the member's
   * first prompt, so the member starts on it at once and has its id to answer with task_update. `text` is that prompt block.
   */
  openLaunchTask(team: Team, assignee: string, message: string): { id: string; text: string } {
    const task = this.store.create(team.id, { from: ORCHESTRATOR_LABEL, to: assignee, fromRef: this.refOf(team, ORCHESTRATOR_LABEL), message });
    this.updates.notify(team.id, assignee, task.id);
    this.updates.markRead(team.id, assignee, [task.id]);
    this.updates.pushed(team.id, assignee, [task.id]);
    this.recordRule(team, assignee, [task], false);
    return { id: task.id, text: noticePrompt(assignee, [task], { report: Boolean(team.alwaysOn) }) };
  }

  /** A launch that failed after `openLaunchTask`: the task is canceled, so it does not wait for a member that never started. */
  dropLaunchTask(teamId: string, taskId: string, reason: string): void {
    try {
      this.store.update(teamId, taskId, { by: ORCHESTRATOR_LABEL, state: toTaskState('canceled'), message: reason });
    } catch (error) {
      this.log(`could not cancel ${taskId} after a failed launch: ${(error as Error).message}`);
    }
  }

  /** Queues `text` for `label` as the plugin's own prompt, followed by the tasks still open for it. Throws if it cannot be queued. */
  async welcomeBack(paseo: PaseoApi, team: Team, label: string, text: string, kind: PluginTurn = 'task'): Promise<string[]> {
    const member = this.memberOf(team, label);
    if (!member) throw new Error(`${label} is not on the team.`);
    const open = this.openTasksOf(team.id, label).reverse();
    const prompt = [text, ...(open.length ? [noticePrompt(label, open, { whole: true, report: Boolean(team.alwaysOn) })] : [])].join('\n\n');
    this.presence.expectTurn(member.agentId, kind, originOfTasks(open));
    await this.deliver(paseo, member, prompt);
    this.recordRule(team, label, open, true);
    if (open.length) {
      this.updates.markRead(team.id, label, open.map(task => task.id));
      this.updates.pushed(team.id, label, open.map(task => task.id));
    }
    return open.map(task => task.id);
  }

  /** Leaves a note for the orchestrator without prompting it: it reads the note in its next task_wait or task tool result. */
  noteOrchestrator(team: Team, text: string): void {
    this.addNote(team.id, text);
  }

  /** Tells the orchestrator something happened: at once if it is idle, else in its task_wait result or after its turn. The user's own session is not interrupted: it reads this in its next task_wait or task tool result. */
  async notifyOrchestrator(paseo: PaseoApi, team: Team, text: string): Promise<void> {
    this.addNote(team.id, text);
    // An always-on orchestrator is a daemon, not a session the user types in: what the plugin has to tell it wakes it, as a task update does.
    if (team.alwaysOn && this.passive(team, ORCHESTRATOR_LABEL)) {
      this.scheduleWake(paseo, team);
      return;
    }
    await this.notifyNotes(paseo, team);
  }

  /** The notices an always-on orchestrator must act on (the team's own: a member that stopped, hung, was replaced), not the user-steering notes. */
  private wakeNotices(team: Team): string[] {
    return team.alwaysOn ? this.notices.pending(team.id).filter(isTeamNotice) : [];
  }

  /** Agent Card(s): one member's, or the whole team's. */
  agentCards(caller: Caller, label?: string) {
    const { team } = caller;
    const status = (who: string) => this.statusOf(team, who);
    if (label) {
      const card = buildAgentCard(team, label, undefined, status(label));
      if (!card) throw new Error(`${label} is not a member of team ${team.name}.`);
      return card;
    }
    return buildAgentCards(team, undefined, status).map(entry => entry.card);
  }

  /** What the orchestrator reads on a member's card instead of inspecting its branch: its last turn and its tasks by state. */
  private statusOf(team: Team, label: string) {
    const member = this.memberOf(team, label);
    const at = member ? this.presence.lastSeenAt(member.agentId) : undefined;
    const tasks: Record<string, number> = {};
    for (const task of this.openTasksOf(team.id, label)) {
      const name = toTaskStateName(task.status.state);
      tasks[name] = (tasks[name] ?? 0) + 1;
    }
    return {
      ...(at !== undefined ? { lastActivityAt: new Date(at).toISOString() } : {}),
      ...(this.presence.isRunning(member?.agentId ?? '') ? { turn: 'running' as const } : {}),
      ...(Object.keys(tasks).length ? { openTasks: tasks } : {}),
    };
  }

  /* ---- turn hooks ---- */

  /**
   * The member started a turn: the tasks it was sent (its prompt was queued, so they are read) and has not touched move from
   * `submitted` to `working` by themselves. The model is not relied on to call task_update; the sender is not notified.
   */
  private markWorking(team: Team, label: string): void {
    const unread = new Set(this.updates.unread(team.id, label).map(item => item.taskId));
    for (const task of this.store.list(team.id, { to: label, states: ['TASK_STATE_SUBMITTED'] })) {
      if (unread.has(task.id)) continue;
      try {
        const updated = this.store.update(team.id, task.id, { by: label, state: toTaskState('working') });
        this.autoWorking.set(task.id, updated.status.timestamp ?? '');
      } catch (error) {
        this.log(`could not mark ${task.id} working: ${(error as Error).message}`);
      }
    }
  }

  /** Whether the member had `task` when the turn that began at `startedAt` started: a task that arrived during the turn is for the next one. */
  handedBefore(task: Task, startedAt: number | undefined): boolean {
    return startedAt === undefined || this.autoWorking.get(task.id) === (task.status.timestamp ?? '') || Date.parse(task.status.timestamp ?? '') < startedAt;
  }

  /** When the agent last started or ended a turn that the plugin saw (ms since the epoch). */
  lastActivityAt(agentId: string): number | undefined {
    return this.presence.lastSeenAt(agentId);
  }

  /** When the agent last called a plugin tool (ms since the epoch): a turn that keeps reporting is working. */
  lastToolCallAt(agentId: string): number | undefined {
    return this.presence.lastToolCallAt(agentId);
  }

  /** A member is being created with a first prompt: that turn is not the user's. */
  expectLaunch(teamId: string, label: string): void {
    this.launching.add(memberKey(teamId, label));
  }

  /** `agent.turn.before`: the agent is running. A worker's turn that nobody asked for is the user steering it. */
  turnBefore(agent: Pick<PluginHookAgent, 'id' | 'metadata'>): void {
    const { plugin } = this.presence.turnStarted(agent.id, this.now());
    const who = this.identity.lookup(agent);
    if (who?.kind !== 'member') return;
    this.markWorking(who.team, who.label);
    if (plugin || this.launching.delete(memberKey(who.team.id, who.label))) return;
    // Once per member per half hour: the orchestrator needs to know, not to be told at every turn the user types.
    const key = memberKey(who.team.id, who.label);
    const at = this.now();
    if (at - (this.steerNoted.get(key) ?? -Infinity) < STEER_NOTE_EVERY_MS) return;
    this.steerNoted.set(key, at);
    this.addNote(who.team.id, `[agent-teams] The user is steering ${who.label} directly (a turn typed into its session). Expect its tasks to take longer or change.`);
  }

  /**
   * `agent.turn.after`, in place of a Stop hook and a pane monitor: points the member at what it still has unread, and
   * reminds it once about open tasks it did not touch this turn.
   */
  async turnAfter(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>, outcome: 'completed' | 'failed' | 'canceled'): Promise<void> {
    const { startedAt, plugin } = this.presence.turnEnded(agent.id, this.now());
    const who = this.identity.lookup(agent);
    if (!who) return;
    const { team, label } = who;
    const member = this.memberOf(team, label);
    if (!member || member.agentId !== agent.id) return;

    if (this.passive(team, label)) {
      // The turn is over: task updates it did not read during the turn is now for the wake (never sent from inside the turn).
      if (this.updates.unread(team.id, label).length || this.wakeNotices(team).length) this.scheduleWake(paseo, team);
      return;
    }
    if (label === ORCHESTRATOR_LABEL) await this.flushNotes(paseo, team, member);
    else if (!plugin) await this.notifyNotes(paseo, team);
    if (this.updates.unread(team.id, label).length) {
      const warning = await this.flush(paseo, team, label, member);
      if (warning) this.log(warning);
      return;
    }
    // A member on another host finishes its tasks with the end of its turn (the watcher), so there is nothing to remind it of.
    if (label === ORCHESTRATOR_LABEL || outcome !== 'completed' || isRemote(team, member)) return;
    const untouched = this.store.list(team.id, { to: label, states: ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'] })
      // A task that arrived during the turn is queued for the next one, not ignored by this one.
      .filter(task => this.handedBefore(task, startedAt));
    const remindedOf = (task: Task) => { const note = this.reminded.get(task.id); return note?.timestamp === (task.status.timestamp ?? '') ? note : undefined; };
    // Reminded once and the turn it asked for also ended without a task_update: the member is stuck, so the orchestrator is told.
    const stuck = untouched.filter(task => { const note = remindedOf(task); return note !== undefined && startedAt !== undefined && startedAt >= note.at; });
    const open = untouched.filter(task => !remindedOf(task)).reverse();
    if (stuck.length) await this.escalateSilent(paseo, team, label, member, stuck);
    if (open.length === 0) return;
    for (const task of open) this.reminded.set(task.id, { timestamp: task.status.timestamp ?? '', at: this.now() });
    this.presence.expectTurn(member.agentId, 'task', originOfTasks(open));
    try {
      await this.deliver(paseo, member, updatesText([], open.map(task => task.id)));
    } catch (error) {
      this.log(`could not remind ${label}: ${(error as Error).message}`);
    }
  }

  /**
   * The member holding these tasks stopped for good and could not be replaced: they become `input-required` with `message`, so the
   * sender (the orchestrator) is told and decides. Returns the task ids.
   */
  async holdOpenTasks(paseo: PaseoApi, team: Team, label: string, message: string): Promise<string[]> {
    const held: string[] = [];
    for (const task of this.openTasksOf(team.id, label)) {
      this.reminded.delete(task.id);
      try {
        this.store.update(team.id, task.id, { by: label, state: toTaskState('input-required'), message });
      } catch (error) {
        this.log(`could not hold ${task.id}: ${(error as Error).message}`);
        continue;
      }
      held.push(task.id);
      const sender = teamMeta(task).from;
      this.updates.notify(team.id, sender, task.id);
      const warning = await this.tell(paseo, team, sender, { immediate: false });
      if (warning) this.log(warning);
    }
    return held;
  }

  /**
   * A member ended its turn twice with a task open and no task_update (the second time after the reminder). The task becomes
   * `input-required` with its last words, so the orchestrator is told and decides; it is never marked completed from them.
   */
  private async escalateSilent(paseo: PaseoApi, team: Team, label: string, member: RosterMember, stuck: Task[]): Promise<void> {
    const words = await this.lastWords(paseo, member);
    for (const task of stuck) {
      this.reminded.delete(task.id);
      try {
        this.store.update(team.id, task.id, {
          by: label,
          state: toTaskState('input-required'),
          message: `${label} stopped without task_update: it ended its turn twice with ${task.id} open, once after a reminder. ${words ? `Its last words: ${words}` : 'It left no message.'} Answer with task_reply to continue, or task_cancel.`,
        });
      } catch (error) {
        this.log(`could not flag ${task.id} as stuck: ${(error as Error).message}`);
        continue;
      }
      const sender = teamMeta(task).from;
      this.updates.notify(team.id, sender, task.id);
      const warning = await this.tell(paseo, team, sender, { immediate: false });
      if (warning) this.log(warning);
    }
  }

  /** The assistant's last message in the member's latest turn, cut; absent when it cannot be read. */
  private async lastWords(paseo: PaseoApi, member: RosterMember): Promise<string | undefined> {
    try {
      const page = await paseo.agents.ref(member.agentId).timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true });
      let text = '';
      let joined = false;
      for (const { item } of page.entries as unknown as Array<{ item: { type: string; text?: string } }>) {
        if (item.type === 'assistant_message') {
          text = joined ? text + (item.text ?? '') : item.text ?? '';
          joined = true;
        } else {
          joined = false;
        }
      }
      const clean = text.trim().replace(/\s+/g, ' ');
      return clean ? truncate(clean, LAST_WORDS_MAX) : undefined;
    } catch (error) {
      this.log(`could not read the last words of ${member.label}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /* ---- waking the orchestrator ---- */

  /**
   * Task updates for an orchestrator that is the user's own session: arms one timer for the team (if none is armed), so that a burst of
   * finishes makes one prompt. The timer fires `wakeNow`, which only prompts an orchestrator that is idle.
   */
  private scheduleWake(paseo: PaseoApi, team: Team, delayMs = this.wakeOptions.debounceMs ?? WAKE_DEBOUNCE_MS): void {
    this.wakePaseo.set(team.id, paseo);
    this.wakeState.setPending(team.id, this.updates.unread(team.id, ORCHESTRATOR_LABEL).map(item => item.taskId));
    if (this.wakeTimers.has(team.id)) return;
    const fire = () => {
      this.wakeTimers.delete(team.id);
      void this.wakeNow(team.id).catch(error => this.log(`could not wake the orchestrator of ${team.id}: ${(error as Error).message}`));
    };
    const handle = (this.wakeOptions.setTimer ?? ((run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return timer; }))(fire, Math.max(0, delayMs));
    this.wakeTimers.set(team.id, handle);
  }

  hasWakeTimer(teamId: string): boolean {
    return this.wakeTimers.has(teamId);
  }

  /**
   * Sends the orchestrator one prompt with the task updates it has not read, if it is idle now (not running a turn, not in task_wait, its
   * last turn over for `minIdleMs`) and was not woken within `minGapMs`. If it is busy, the end of its turn schedules this again,
   * so no timer polls. Returns what happened, for the tests and the log.
   */
  async wakeNow(teamId: string): Promise<'woken' | 'none' | 'busy' | 'later' | 'off' | 'failed'> {
    const mode = (await this.wakeOptions.mode?.()) ?? 'idle';
    if (mode === 'off') return 'off';
    const paseo = this.wakePaseo.get(teamId);
    const team = this.teams.get(teamId);
    const member = team && !team.endedAt && isAdopted(team) ? this.memberOf(team, ORCHESTRATOR_LABEL) : undefined;
    if (!paseo || !team || !member) {
      this.wakeState.setPending(teamId, []);
      return 'none';
    }
    // A paused always-on team (by the user or by its daily budget) is not prompted: a wake queued before the pause is held, and the orchestrator reads what waits when it runs again.
    if (team.alwaysOn?.pausedAt) return 'off';
    const seen = this.notified.get(team.id) ?? new Set<string>();
    const fresh = this.updates.unread(team.id, ORCHESTRATOR_LABEL).filter(item => mode === 'idle' || !seen.has(item.taskId));
    // The weekly tidy check is for the orchestrator alone: where the user chose to be notified instead of the orchestrator being prompted, it is not passed on.
    const notices = this.wakeNotices(team).filter(text => mode === 'idle' || (!this.noticesToldToUser.has(`${team.id}:${text}`) && !text.startsWith(TIDY_NOTICE)));
    if (fresh.length === 0 && notices.length === 0) {
      this.wakeState.setPending(teamId, []);
      return 'none';
    }
    if (mode === 'notify') return this.notifyUser(team, member, fresh.map(item => item.taskId), seen, notices);
    // Running or in task_wait: it reads the task updates in its tool results, and the end of its turn calls this again.
    if (this.presence.isRunning(member.agentId) || this.presence.isWaiting(member.agentId)) return 'busy';
    const at = this.now();
    const idleFor = at - (this.presence.lastTurnEndedAt(member.agentId) ?? -Infinity);
    const sinceWake = at - (this.wakeState.lastWakeAt(team.id) ?? -Infinity);
    const minIdle = this.wakeOptions.minIdleMs ?? WAKE_MIN_IDLE_MS;
    const minGap = this.wakeOptions.minGapMs ?? WAKE_MIN_GAP_MS;
    const wait = Math.max(minIdle - idleFor, minGap - sinceWake);
    if (wait > 0) {
      this.scheduleWake(paseo, team, wait);
      return 'later';
    }
    const warning = (notices.length ? await this.deliverNotices(paseo, team, member) : undefined) ?? (fresh.length ? await this.flush(paseo, team, ORCHESTRATOR_LABEL, member) : undefined);
    if (warning) {
      const failures = (this.wakeFailures.get(team.id) ?? 0) + 1;
      this.wakeFailures.set(team.id, failures);
      this.log(warning);
      if (failures < WAKE_MAX_FAILURES) this.scheduleWake(paseo, team, minGap);
      return 'failed';
    }
    this.wakeFailures.delete(team.id);
    this.wakeState.woken(team.id, at);
    return 'woken';
  }

  /** `notify` mode: the user is told (one notification, no prompt, no tokens); the orchestrator keeps the task updates unread for its next task call. */
  private async notifyUser(team: Team, member: RosterMember, ids: string[], seen: Set<string>, notices: string[] = []): Promise<'woken' | 'failed'> {
    const tasks = ids.map(id => this.store.get(team.id, id)).filter((t): t is Task => Boolean(t));
    const lines = [...noticePrompt(ORCHESTRATOR_LABEL, tasks).split('\n').filter(line => line.startsWith('[task')).map(line => line.replace(/^\[task (\S+?):? /, '$1 ')), ...notices];
    try {
      await this.wakeOptions.notify?.({ teamId: team.id, agentId: member.agentId, title: `${team.name}: ${tasks.length === 1 && notices.length === 0 ? 'a member has an update' : `${tasks.length + notices.length} updates from members`}`, body: truncate(lines.join('\n'), 300), key: `${team.id}:${[...ids, ...notices].join(',')}` });
    } catch (error) {
      this.log(`could not notify the user about ${team.id}: ${(error as Error).message}`);
      return 'failed';
    }
    for (const id of ids) seen.add(id);
    for (const text of notices) this.noticesToldToUser.add(`${team.id}:${text}`);
    this.notified.set(team.id, seen);
    this.wakeState.woken(team.id, this.now());
    this.wakeState.setPending(team.id, []);
    return 'woken';
  }

  /** Queues the pending notices for the always-on orchestrator as one prompt; they are dropped only once it is queued. A warning when it could not be. */
  private async deliverNotices(paseo: PaseoApi, team: Team, member: RosterMember): Promise<string | undefined> {
    const pending = this.notices.pending(team.id);
    if (pending.length === 0) return undefined;
    this.presence.expectTurn(member.agentId);
    try {
      await this.deliver(paseo, member, digest(pending).join('\n'));
    } catch (error) {
      this.log(`could not queue the notices for ${ORCHESTRATOR_LABEL}: ${(error as Error).message}`);
      return `${ORCHESTRATOR_LABEL} could not be reached (${(error as Error).message}); the notices are kept.`;
    }
    this.notices.remove(team.id, text => pending.includes(text));
    return undefined;
  }

  /**
   * After a restart of the daemon: teams whose orchestrator had unread task updates get their wake again. The plugin has no client of its
   * own, so this runs from the first hook or tool call that has one; later calls do nothing.
   */
  resumeWakes(paseo: PaseoApi): void {
    if (this.wakesResumed) return;
    this.wakesResumed = true;
    for (const team of this.teams.list()) {
      if (team.endedAt || !isAdopted(team)) continue;
      const pending = this.wakeState.pending(team.id).filter(id => this.store.get(team.id, id));
      if (pending.length === 0 && this.wakeNotices(team).length === 0) continue;
      for (const id of pending) this.updates.notify(team.id, ORCHESTRATOR_LABEL, id);
      this.scheduleWake(paseo, team);
    }
  }

  private addNote(teamId: string, note: string): void {
    this.notices.add(teamId, note);
  }

  /** What is waiting for the orchestrator, taken: it reads it now. Nothing for any other member. */
  drainNotes(caller: Caller): string[] {
    return caller.label === ORCHESTRATOR_LABEL ? digest(this.notices.drain(caller.team.id)) : [];
  }

  /** Queues the notes about user steering for the orchestrator, unless it is running or waiting (it reads them in its wait result, or after its turn). */
  async notifyNotes(paseo: PaseoApi, team: Team): Promise<void> {
    const orchestrator = this.memberOf(team, ORCHESTRATOR_LABEL);
    if (!orchestrator || this.passive(team, ORCHESTRATOR_LABEL) || this.presence.isRunning(orchestrator.agentId) || this.presence.isWaiting(orchestrator.agentId)) return;
    await this.flushNotes(paseo, team, orchestrator);
  }

  private async flushNotes(paseo: PaseoApi, team: Team, orchestrator: RosterMember): Promise<void> {
    const notes = this.notices.drain(team.id);
    if (notes.length === 0) return;
    this.presence.expectTurn(orchestrator.agentId);
    try {
      await this.deliver(paseo, orchestrator, digest(notes).join('\n'));
    } catch (error) {
      this.log(`could not tell the orchestrator about the user: ${(error as Error).message}`);
    }
  }
}
