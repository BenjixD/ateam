// Members on another Paseo host (design 6.5). The orchestrator's daemon A launches a member on a connected host B through
// `paseo.hosts.client(serverId)`. B's own plugin hooks never see the member (they run on B, and B has no team), so everything
// the hooks do for a local member is done here by watching the member's timeline from A: the end of a turn completes the
// member's tasks with its final message (it has no task tools), and its permission requests go through the permission policy.
import type { PaseoApi } from '@getpaseo/client';
import type { JsonValue } from '@getpaseo/protocol/agent-types';
import { isRemote, type RosterMember, type Team } from '../model';
import type { TaskService } from '../tasks';
import type { PermissionPolicy } from './permissions';
import { teamMetaValue } from './meta';
import type { TeamStore } from './store';

/** A host this daemon is connected to: found by registration id, server id or label. */
export interface HostRef {
  serverId: string;
  label: string;
}

/** The longest result copied into a task: a final message is a summary, not a transcript. */
const MAX_RESULT = 6000;

const clip = (text: string) => (text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT - 1)}… [cut: ${text.length - MAX_RESULT + 1} more characters]` : text);

/**
 * The clients of the connected hosts. A client is made on first use and kept, so a watcher's subscription lives as long as the
 * daemon's connection to the host; one that fails is dropped and made again.
 */
export class RemoteHosts {
  private readonly clients = new Map<string, Promise<PaseoApi>>();
  private self?: string;

  async selfId(paseo: PaseoApi): Promise<string> {
    return (this.self ??= (await paseo.hosts.list()).self.serverId);
  }

  /** The connected host called `name` (its label, server id or registration id); throws, naming the hosts there are, when there is none online. */
  async resolve(paseo: PaseoApi, name: string): Promise<HostRef> {
    const { hosts } = await paseo.hosts.list();
    const nameOf = (h: { label: string | null; serverId: string | null; registrationId: string }) => h.label ?? h.serverId ?? h.registrationId;
    const found = hosts.find(h => h.registrationId === name || h.serverId === name) ?? hosts.find(h => h.label === name);
    if (!found) {
      throw new Error(`No connected host "${name}". ${hosts.length ? `Connected: ${hosts.map(h => `${nameOf(h)} (${h.serverId ?? 'not reached yet'})`).join(', ')}.` : 'This daemon has no connected hosts: add one with `paseo host add`.'}`);
    }
    if (found.status !== 'online' || !found.serverId) throw new Error(`Host ${nameOf(found)} is ${found.status}, not online.`);
    return { serverId: found.serverId, label: nameOf(found) };
  }

  /** The API of `serverId`: `paseo` itself for this daemon, else the connected host's client. */
  async apiFor(paseo: PaseoApi, serverId: string): Promise<PaseoApi> {
    if (serverId === (await this.selfId(paseo))) return paseo;
    let client = this.clients.get(serverId);
    if (!client) {
      client = paseo.hosts.client(serverId);
      this.clients.set(serverId, client);
      client.catch(() => this.clients.delete(serverId));
    }
    return client;
  }

  /** Forgets a host's client (it failed, or the host was removed); the next call makes a new one. */
  drop(serverId: string): void {
    const client = this.clients.get(serverId);
    this.clients.delete(serverId);
    void client?.then(api => api.dispose()).catch(() => undefined);
  }

  /** The label of the host, for messages; the server id when it is not found. */
  async labelOf(paseo: PaseoApi, serverId: string): Promise<string> {
    try {
      return (await paseo.hosts.list()).hosts.find(h => h.serverId === serverId)?.label ?? serverId;
    } catch {
      return serverId;
    }
  }
}

/** What launch and retire need to run a member on another host. */
export interface RemoteSupport {
  hosts: RemoteHosts;
  /** Starts following the member; resolves once the subscription is live, rejects if it cannot be made. */
  watch(paseo: PaseoApi, team: Team, member: RosterMember): Promise<void>;
  stop(agentId: string): void;
}

/** The member as the task and retire code know an agent: its id and team metadata. */
interface Followed {
  id: string;
  provider: string;
  metadata: Record<string, JsonValue>;
}

export interface WatcherDeps {
  store: TeamStore;
  tasks: TaskService;
  hosts: RemoteHosts;
  permissions: PermissionPolicy;
  /** The retire policy's turn-end hook; set after construction because retiring a member stops its watch. */
  onTurnEnd?: (paseo: PaseoApi, agent: Pick<Followed, 'id' | 'metadata'>) => Promise<void>;
  /** A turn of a remote member began or ended, as the stream says (the daemon's own hooks do not run for it): the idle compactor counts them. */
  turns?: { began: (agent: Pick<Followed, 'id' | 'metadata'>) => void; ended: (agent: Pick<Followed, 'id' | 'metadata'>) => void };
  now?: () => number;
  log?: (message: string) => void;
}

interface Turn {
  startedAt: number;
  /** The assistant's latest message of the turn: consecutive pieces joined; a tool call or anything else starts the next. */
  text: string;
  inMessage: boolean;
}

interface Watch {
  stop: () => void;
  turn?: Turn;
  /** Events are handled one at a time, in order. */
  chain: Promise<void>;
}

type Outcome = 'completed' | 'failed' | 'canceled';

/** One event of the timeline stream, as far as the watcher reads it. */
type StreamEvent = { type: string } & Record<string, any>;

/**
 * Follows each remote member's timeline. Tasks the plugin handed to the member before a turn started are completed with that
 * turn's final message when it ends (a failed turn fails them); tasks that arrive during a turn wait for the next one.
 */
export class RemoteWatcher {
  private readonly watches = new Map<string, Watch>();
  private readonly log: (message: string) => void;

  constructor(private readonly deps: WatcherDeps) {
    this.log = deps.log ?? (() => {});
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  isWatching(agentId: string): boolean {
    return this.watches.has(agentId);
  }

  async watch(paseo: PaseoApi, team: Team, member: RosterMember): Promise<void> {
    if (this.watches.has(member.agentId)) return;
    const api = await this.deps.hosts.apiFor(paseo, member.serverId);
    const state: Watch = { stop: () => {}, chain: Promise.resolve() };
    const followed: Followed = { id: member.agentId, provider: member.provider, metadata: { team: teamMetaValue({ teamId: team.id, label: member.label }) } };
    const host = member.host ?? member.serverId;
    const subscription = api.agents.ref(member.agentId).timeline.subscribe(update => {
      const { event } = update as { event: StreamEvent };
      state.chain = state.chain
        .then(() => this.onEvent({ home: paseo, api, teamId: team.id, followed, host, state }, event))
        .catch(error => this.log(`${member.label}: ${(error as Error).message}`));
    });
    state.stop = () => { void subscription.release?.(); };
    try {
      await subscription.ready;
    } catch (error) {
      state.stop();
      throw new Error(`could not follow ${member.label} on ${host}: ${(error as Error).message}`);
    }
    this.watches.set(member.agentId, state);
    this.log(`${member.label}: following it on ${host}`);
  }

  stop(agentId: string): void {
    this.watches.get(agentId)?.stop();
    this.watches.delete(agentId);
  }

  /** Follows every remote member of every live team that is not followed yet (after a daemon restart, or a subscription that stopped). */
  async ensure(paseo: PaseoApi): Promise<void> {
    for (const team of this.deps.store.list()) {
      if (team.endedAt) continue;
      for (const member of team.members.filter(m => isRemote(team, m) && !this.watches.has(m.agentId))) {
        try {
          await this.watch(paseo, team, member);
        } catch (error) {
          this.log((error as Error).message);
        }
      }
    }
  }

  private async onEvent(ctx: Context, event: StreamEvent): Promise<void> {
    const { state } = ctx;
    switch (event.type) {
      case 'turn_started':
        state.turn = { startedAt: this.now(), text: '', inMessage: false };
        this.deps.turns?.began(ctx.followed);
        this.deps.tasks.turnBefore(ctx.followed);
        return;
      case 'timeline': {
        const item = event.item as { type: string; text?: string };
        if (!state.turn) this.deps.turns?.began(ctx.followed);
        const turn = (state.turn ??= { startedAt: this.now(), text: '', inMessage: false });
        if (item.type === 'assistant_message') {
          turn.text = turn.inMessage ? turn.text + (item.text ?? '') : item.text ?? '';
          turn.inMessage = true;
        } else {
          turn.inMessage = false;
        }
        return;
      }
      case 'permission_requested':
        await this.deps.permissions.onPermission(ctx.api, ctx.followed, event.request, { home: ctx.home, host: ctx.host });
        return;
      case 'permission_resolved':
        // An allow the user gave on that host (its UI or the member's pane) is kept like one given here (G10 C8).
        await this.deps.permissions.onResolved(ctx.followed, event.requestId, event.resolution);
        return;
      case 'turn_completed':
        return this.turnEnded(ctx, 'completed');
      case 'turn_failed':
        return this.turnEnded(ctx, 'failed', String(event.error ?? 'the turn failed'));
      case 'turn_canceled':
        return this.turnEnded(ctx, 'canceled');
      case 'subscription_restored':
        return this.reconcile(ctx);
      case 'error':
        this.log(`${ctx.followed.id}: the timeline subscription stopped (${String(event.error)}); it is followed again with the next hook`);
        this.watches.delete(ctx.followed.id);
        return;
    }
  }

  /** After a reconnect events may have been missed: answer the requests that wait, and end a turn that ended meanwhile. */
  private async reconcile(ctx: Context): Promise<void> {
    const ref = ctx.api.agents.ref(ctx.followed.id);
    await ref.refresh();
    for (const request of ref.pendingPermissions ?? []) {
      await this.deps.permissions.onPermission(ctx.api, ctx.followed, request as never, { home: ctx.home, host: ctx.host });
    }
    if (ctx.state.turn && ref.status !== 'running') await this.turnEnded(ctx, 'completed');
  }

  private async turnEnded(ctx: Context, outcome: Outcome, error?: string): Promise<void> {
    const { home, api, followed, state } = ctx;
    const turn = state.turn;
    state.turn = undefined;
    this.deps.turns?.ended(followed);
    const team = this.deps.store.get(ctx.teamId);
    const member = team?.members.find(m => m.agentId === followed.id);
    if (!team || !member) return;
    if (outcome !== 'canceled') {
      const text = outcome === 'failed' ? error! : (turn?.text.trim() || (await this.finalMessage(api, followed.id)) || '(no reply text)');
      await this.completeTasks(home, team, member, turn?.startedAt ?? this.now(), outcome, text);
    }
    await this.deps.tasks.turnAfter(home, followed, outcome);
    await this.deps.onTurnEnd?.(home, followed);
  }

  /** The tasks handed to the member before the turn began: completed with the final message, or failed with the turn's error. */
  private async completeTasks(home: PaseoApi, team: Team, member: RosterMember, startedAt: number, outcome: 'completed' | 'failed', text: string): Promise<void> {
    const { tasks } = this.deps;
    const open = tasks.store.list(team.id, { to: member.label, states: ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'] })
      .filter(task => tasks.handedBefore(task, startedAt))
      .reverse();
    for (const task of open) {
      try {
        await tasks.update(home, { team, label: member.label, agentId: member.agentId }, { taskId: task.id, state: outcome === 'completed' ? 'completed' : 'failed', message: clip(text) });
      } catch (error) {
        this.log(`${member.label}: could not close ${task.id}: ${(error as Error).message}`);
      }
    }
  }

  /** The assistant's last message in the agent's latest turn, for a turn whose live events were missed. */
  private async finalMessage(api: PaseoApi, agentId: string): Promise<string | undefined> {
    try {
      const page = await api.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true });
      let text = '';
      let joined = false;
      for (const { item } of page.entries as Array<{ item: { type: string; text?: string } }>) {
        if (item.type === 'assistant_message') {
          text = joined ? text + (item.text ?? '') : item.text ?? '';
          joined = true;
        } else {
          joined = false;
        }
      }
      return text.trim() || undefined;
    } catch (error) {
      this.log(`${agentId}: could not read its last message: ${(error as Error).message}`);
      return undefined;
    }
  }
}

/** A remote member's last turns as plain text, for a pane: its session runs on another host, where this machine cannot attach to it. */
export async function remoteTranscript(api: PaseoApi, member: Pick<RosterMember, 'label' | 'agentId'>, host: string, now: Date = new Date()): Promise<string> {
  const page = await api.agents.ref(member.agentId).timeline.refetch({ direction: 'tail', limit: 8, wholeTurns: true });
  const lines = [`# ${member.label} on ${host}: a snapshot of its last turns, taken ${now.toISOString()} (read only)`, `# Its session runs on ${host}: follow it live in Paseo there. Click the member again for a fresh snapshot. Quit with q.`, ''];
  for (const { item } of page.entries as Array<{ item: { type: string; text?: string; name?: string; tool?: string } }>) {
    if (item.type === 'user_message') lines.push('## user', item.text ?? '', '');
    else if (item.type === 'assistant_message') lines.push('## assistant', item.text ?? '', '');
    else if (item.type === 'tool_call') lines.push(`[tool: ${item.name ?? item.tool ?? '?'}]`);
  }
  if (lines.length === 3) lines.push('(nothing in its timeline yet)');
  return lines.join('\n') + '\n';
}

/** What one watch needs to handle an event. */
interface Context {
  /** This daemon's API, where the orchestrator and the tasks are. */
  home: PaseoApi;
  /** The member's host's API. */
  api: PaseoApi;
  teamId: string;
  followed: Followed;
  host: string;
  state: Watch;
}
