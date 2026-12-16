// Members that die silently: an agent that is closed or errored, or that never picks up its task, while the roster still lists it as
// active (so resume_member refuses it and the task sits in `submitted`). The plugin notices (a sweep while a member holds open
// tasks, the close hook, a launch or resume that finds a dead record), reloads the agent, and when that does not bring it back
// replaces it with a fresh member of the same label that takes over its worktree and its open tasks. The orchestrator is told
// one short line ("replacing X with a new worker"); the details go to HISTORY.md and the log.
import { existsSync } from 'node:fs';
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { isRemote, type RosterMember, type Team } from '../projects';
import { ORCHESTRATOR_LABEL, sleep as defaultSleep } from '../shared';
import type { TaskService } from '../tasks';
import { markCharterMember } from '../teams/charter';
import { appendHistory } from '../worktrees';
import type { LaunchInput, LaunchOptions, LaunchResult } from './launch';
import { readTeamMeta } from './meta';
import type { RemoteSupport } from './remote';
import type { TeamStore } from './store';
import type { WindowManager } from './windows';

/** A task that is still `submitted` this long after it was sent to an agent that is not running was not picked up. */
const SILENT_MS = 5 * 60_000;
/** While a member holds open tasks, its agent is looked at this often. */
const SWEEP_MS = 60_000;
/** After a reload: how long the agent has to come back, and then to start on its tasks. */
const ALIVE_WITHIN_MS = 20_000;
const PICKUP_WITHIN_MS = 45_000;
const STEP_MS = 1_000;

const NOT_FOUND = /not found|unknown agent|no such/i;

export interface Problem {
  kind: 'dead' | 'silent';
  reason: string;
}

export interface HealthDeps {
  store: TeamStore;
  tasks: TaskService;
  windows: WindowManager;
  remote?: RemoteSupport;
  /** Starts the member again (launchMember, with the deps of launch_member). */
  launch: (paseo: PaseoApi, team: Team, input: LaunchInput, options: LaunchOptions) => Promise<LaunchResult>;
  /** The member is being retired or resumed right now: leave it alone. */
  busy?: (teamId: string, label: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  schedule?: (fn: () => void, ms: number) => () => void;
  log?: (message: string) => void;
  silentMs?: number;
  sweepMs?: number;
  aliveWithinMs?: number;
  pickupWithinMs?: number;
}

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

export class Health {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly schedule: NonNullable<HealthDeps['schedule']>;
  private readonly log: (message: string) => void;
  private readonly sweeps = new Map<string, () => void>();
  private readonly healing = new Set<string>();
  private paseo: PaseoApi | undefined;

  constructor(private readonly deps: HealthDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.schedule = deps.schedule ?? defaultSchedule;
    this.log = deps.log ?? (() => {});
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
    if (this.sweeps.has(teamId)) {
      if (delayMs === undefined) return;
      this.sweeps.get(teamId)!();
    }
    this.sweeps.set(teamId, this.schedule(() => {
      this.sweeps.delete(teamId);
      void this.sweep(teamId).catch(error => this.log(`health check of ${teamId} failed: ${(error as Error).message}`));
    }, delayMs ?? this.deps.sweepMs ?? SWEEP_MS));
  }

  /** `agent.close.after` for a member: closed by the plugin (retire), by the user, or it died. The next look is soon. */
  onClosed(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>): void {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || meta.label === ORCHESTRATOR_LABEL) return;
    this.watch(paseo, this.deps.store.idOf(meta.project), 5_000);
  }

  private async sweep(teamId: string): Promise<void> {
    const paseo = this.paseo;
    const team = this.deps.store.get(teamId);
    if (!paseo || !team || team.endedAt) return;
    let again = false;
    for (const listed of team.members) {
      if (listed.label === ORCHESTRATOR_LABEL || this.deps.busy?.(teamId, listed.label)) continue;
      if (this.deps.tasks.openTasksOf(teamId, listed.label).length === 0) continue;
      again = true;
      const current = this.deps.store.get(teamId);
      const entry = current?.members.find(m => m.label === listed.label && m.agentId === listed.agentId);
      if (!current || !entry) continue;
      const problem = await this.inspect(paseo, teamId, entry);
      if (problem) await this.heal(paseo, current, entry, problem).catch(error => this.log(`could not heal ${entry.label}: ${(error as Error).message}`));
    }
    if (again) this.watch(paseo, teamId);
  }

  /**
   * Whether the member's agent is dead (closed, errored or deleted) or silent: a task sent to it is still `submitted` after
   * `silentMs` while it runs no turn and waits for no permission. A lookup that fails for another reason is no verdict.
   */
  async inspect(paseo: PaseoApi, teamId: string, entry: RosterMember): Promise<Problem | undefined> {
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
    if (status === 'error') return { kind: 'dead', reason: `its agent is in error${error}` };
    if (status === 'running' || (ref.pendingPermissions ?? []).length > 0) return undefined;
    const silentMs = this.deps.silentMs ?? SILENT_MS;
    const waiting = this.deps.tasks.openTasksOf(teamId, entry.label)
      .filter(task => task.status.state === 'TASK_STATE_SUBMITTED' && this.now() - Date.parse(task.status.timestamp ?? '') >= silentMs);
    if (waiting.length === 0) return undefined;
    return { kind: 'silent', reason: `${waiting.map(task => task.id).join(', ')} still submitted after ${Math.round(silentMs / 60_000)} min, and its agent is not working${error}` };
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
    const problem = await this.inspect(paseo, team.id, entry);
    return problem ? this.heal(paseo, team, entry, problem) : undefined;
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
        this.history(team, `${label}: ${problem.reason}; its agent was reloaded and is working again.`);
        return { agentId: entry.agentId, message: `${label}'s agent was reloaded and is back${handed.length ? `; its open tasks were sent to it again: ${handed.join(', ')}` : ''}.`, openTasks: handed, replaced: false };
      }
      return await this.replace(paseo, team, entry, problem);
    } finally {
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
      await this.deps.tasks.welcomeBack(paseo, team, entry.label, '[team] The plugin restarted you because you were not picking up your tasks. Carry on with the tasks below.');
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
   * A fresh member with the same label: the dead one leaves the roster (its agent is archived, its pane closed), the new one
   * starts in the same worktree with a brief saying to carry on from what is there, and the open tasks move over. If the
   * charter's model is what failed, it starts on the provider's default. When no member can be started, the tasks go to
   * `input-required`.
   */
  private async replace(paseo: PaseoApi, team: Team, entry: RosterMember, problem: Problem): Promise<Revived> {
    const label = entry.label;
    if (isRemote(team, entry)) return this.giveUp(paseo, team, entry, problem, `it runs on ${entry.host ?? entry.serverId}, where the plugin cannot start a new member; launch ${label} again there`);

    const open = this.deps.tasks.openTasksOf(team.id, label).map(task => task.id);
    const worktree = entry.worktree && existsSync(entry.worktree.path) ? entry.worktree : undefined;
    this.deps.store.update(team.id, current => {
      current.members = current.members.filter(m => m.label !== label);
      if (current.charter) markCharterMember(current.charter, label, 'planned');
    });
    await this.deps.windows.close(entry.agentId, entry.paneSessionId).catch(() => undefined);
    await (await this.apiOf(paseo, entry)).agents.ref(entry.agentId).archive().catch(() => undefined);

    const brief = `You take over as ${label} from an earlier ${label} whose agent stopped working.${worktree ? ' Its worktree and branch are yours now: run git log and git status first, and carry on from what is there.' : ''} Your open tasks follow as a prompt; answer them with task_update.`;
    let launched: LaunchResult | undefined;
    const failures: string[] = [];
    for (const defaultModel of [false, true]) {
      try {
        launched = await this.deps.launch(paseo, this.deps.store.get(team.id)!, { member: label, brief }, { ...(worktree ? { reuseWorktree: worktree } : {}), defaultModel });
        break;
      } catch (error) {
        failures.push((error as Error).message);
      }
    }
    if (!launched) return this.giveUp(paseo, team, entry, problem, failures[failures.length - 1] ?? 'it could not be started');

    let handed: string[] = [];
    if (open.length) {
      try {
        handed = await this.deps.tasks.welcomeBack(paseo, this.deps.store.get(team.id)!, label, `[team] You replace an earlier ${label} that stopped working. Carry on with the tasks below.`);
      } catch (error) {
        this.log(`${label}: could not hand over its tasks: ${(error as Error).message}`);
      }
    }
    const detail = `${label}: ${problem.reason}; its agent could not be reloaded, so ${launched.agentId} replaced ${entry.agentId}${worktree ? ` (same worktree ${worktree.path})` : ''}${handed.length ? `; tasks handed over: ${handed.join(', ')}` : ''}${failures.length ? `; the first start failed: ${failures[0]}` : ''}.`;
    this.history(team, detail);
    this.log(detail);
    // What the user hears: this line only. The reason is in HISTORY.md.
    await this.deps.tasks.notifyOrchestrator(paseo, this.deps.store.get(team.id) ?? team, `[team] Replacing ${label} with a new worker${handed.length ? `; its tasks (${handed.join(', ')}) moved over` : ''}. Tell the user only that, no details.`);
    return { agentId: launched.agentId, message: `${label} was replaced with a new worker (agent ${launched.agentId})${handed.length ? `; its open tasks were handed over: ${handed.join(', ')}` : ''}.`, openTasks: handed, replaced: true };
  }

  /** No member could be started: the open tasks are `input-required` with the reason, and the orchestrator is told in one line. */
  private async giveUp(paseo: PaseoApi, team: Team, entry: RosterMember, problem: Problem, why: string): Promise<never> {
    const label = entry.label;
    const held = await this.deps.tasks.holdOpenTasks(paseo, team, label, `${label} stopped (${problem.reason}) and could not be replaced: ${why}. Fix that and launch_member ${label} again, or task_cancel.`);
    this.history(team, `${label}: ${problem.reason}; it could not be replaced: ${why}.`);
    await this.deps.tasks.notifyOrchestrator(paseo, this.deps.store.get(team.id) ?? team, `[team] ${label} stopped and no new worker could be started${held.length ? `; its tasks (${held.join(', ')}) wait for you` : ''}: ${why}.`);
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
