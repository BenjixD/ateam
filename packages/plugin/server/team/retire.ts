// Retire, resume and team end (design 6.4): a finished member's agent is archived (its pane closes with it) and its worktree
// removed once that loses nothing; the charter member is marked `retired` with how to bring it back. Ported from iterm-mcp's
// worktrees/retire.ts; the pane, the session and the git worktree become a Paseo agent (archive and unarchive) and a Paseo
// worktree workspace. The checks and their messages are iterm-mcp's.
import { existsSync } from 'node:fs';
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { messageText } from '../protocol';
import { agentName, type Namer, summarize } from './names';
import { charterMemberOf, isRemote, linksOf, retireOf, type ResumeInfo, type RosterMember, type Team, type WorktreeInfo } from '../model';
import { ORCHESTRATOR_LABEL, oneSentence } from '../shared';
import type { TaskService } from '../tasks';
import { markCharterMember } from '../teams/charter';
import { appendHistory, type CleanupOptions, createMemberWorktree, type Git, planWorktree, removeWorktree, runGit, worktreeBlocker } from '../worktrees';
import { readTeamMeta, teamMetaValue } from './meta';
import { baseProvider, isOpencode } from './providers';
import { Panes } from './panes';
import { alwaysOnEndRefusal, isAlwaysOn } from './alwaysOn';
import type { RemoteSupport } from './remote';
import type { TeamStore } from './store';
import type { WindowManager } from './windows';

/** A blocked automatic retire is looked at again after this long. */
const RECHECK_MS = 60_000;

const PR_URL = /https?:\/\/[^\s)>\]]+\/pull\/\d+/;

/** Why a member retires: it finished, the orchestrator asked, the team ended, or the user archived it in Paseo. */
export type RetireCause = 'finished' | 'requested' | 'team ended' | 'archived by hand';

export interface RetireOutcome {
  label: string;
  retired: boolean;
  /** Why it stays, when it does; or, for a retired member, why its worktree was kept. */
  reason?: string;
  /** What happened to its worktree: removed with its workspace, kept (see `reason`), or it had none. */
  worktree?: 'removed' | 'kept' | 'none';
  branch?: string;
  pr?: string;
  /** The open tasks it held: canceled (requested, team ended) or still assigned (archived by hand). */
  openTasks?: string[];
  /** Why its pane stayed open, when the pane could not be closed: the member is retired all the same. */
  paneLeftOpen?: string;
  message: string;
}

export interface ResumeOutcome {
  label: string;
  agentId: string;
  branch?: string;
  worktree?: WorktreeInfo;
  paneSessionId?: string;
  /** Open tasks that were handed to it again. */
  openTasks: string[];
  message: string;
}

export interface EndTeamOutcome {
  closed: string[];
  kept: Array<{ label: string; reason: string }>;
  worktreesKept: Array<{ label: string; reason?: string }>;
  workspaceArchived: boolean;
}

export interface RetirerDeps {
  store: TeamStore;
  tasks: TaskService;
  windows: WindowManager;
  /** Names the member again when it is resumed. */
  namer?: Namer;
  /** Tags the agents and opens the panes the user asks for; shared with the health check. */
  panes?: Panes;
  git?: Git;
  now?: () => Date;
  log?: (message: string) => void;
  recheckMs?: number;
  /** Members on connected hosts (design 6.5): archived and unarchived there, with no pane and no worktree. */
  remote?: RemoteSupport;
  /** Runs `fn` after `ms`; returns a cancel. Default: an unreferenced timer. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** What the orchestrator recorded: a member marked keep-open, or with follow-ups still to come, does not retire on its own. */
  notes?: { keepOpen(teamId: string, label: string): boolean; followUpsFor(teamId: string, label: string): Array<{ id: string }> };
  /** A member the roster lists but whose agent is dead is brought back or replaced by `resume` instead of refused (health.ts). */
  health?: { revive(paseo: PaseoApi, team: Team, label: string): Promise<{ agentId: string; message: string; openTasks: string[] } | undefined> };
  /** The resume notes put in opencode sessions (compaction/noteLedger.ts): a retired member's is taken out, and a team that ends has all of its out. Never fails the retire. */
  resumeNotes?: { clearMember(teamId: string, label: string): Promise<boolean>; clearTeam(teamId: string): Promise<boolean> };
}

interface Pending {
  summary?: string;
  pr?: string;
  /** The reason the last check failed, so it is reported once. */
  blocked?: string;
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

export class Retirer {
  private readonly git: Git;
  private readonly panes: Panes;
  private readonly log: (message: string) => void;
  private readonly schedule: NonNullable<RetirerDeps['schedule']>;
  /** Members whose task completed and who retire at the end of their turn (`<team>/<label>`). */
  private readonly pending = new Map<string, Pending>();
  private readonly rechecks = new Map<string, () => void>();
  /** Members being retired or resumed right now. */
  private readonly busy = new Set<string>();
  /** Members archived (by Paseo) while they were being resumed. */
  private readonly archivedWhileBusy = new Set<string>();

  constructor(private readonly deps: RetirerDeps) {
    this.git = deps.git ?? runGit;
    this.log = deps.log ?? (() => {});
    this.panes = deps.panes ?? new Panes({ store: deps.store, windows: deps.windows, log: this.log });
    this.schedule = deps.schedule ?? defaultSchedule;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private key(teamId: string, label: string): string {
    return `${teamId}/${label}`;
  }

  /** The member is being retired or resumed right now. */
  isBusy(teamId: string, label: string): boolean {
    return this.busy.has(this.key(teamId, label));
  }

  /** What keeps `label`'s worktree (a retired member's kept checkout too) from being closed over (uncommitted or unpushed work, a branch with no upstream); nothing when it has none or holds nothing at risk. */
  async worktreeBlockerOf(team: Team, label: string): Promise<string | undefined> {
    const worktree = team.members.find(m => m.label === label)?.worktree ?? charterMemberOf(team.charter, label)?.checkout;
    return worktree && existsSync(worktree.path) ? worktreeBlocker(worktree, this.cleanupOptions(team, label)) : undefined;
  }

  /** Other members' worktrees: none may be inside the one being removed. */
  private cleanupOptions(team: Team, label: string): CleanupOptions {
    return { git: this.git, otherDirectories: team.members.filter(m => m.label !== label && m.worktree).map(m => m.worktree!.path) };
  }

  private forget(key: string): void {
    this.pending.delete(key);
    this.rechecks.get(key)?.();
    this.rechecks.delete(key);
  }

  /* ---- automatic retire ---- */

  /** A member's task became completed: if its team retires finished members, it retires at the end of its turn. */
  noteCompleted(team: Team, label: string, message: string): void {
    const roster = team.members.find(m => m.label === label);
    if (!team.charter || !roster || retireOf(team.charter, label, roster.roleKind) !== 'auto') return;
    const summary = oneSentence(message);
    const pr = PR_URL.exec(message)?.[0];
    this.pending.set(this.key(team.id, label), { ...(summary ? { summary } : {}), ...(pr ? { pr } : {}) });
  }

  /**
   * `agent.turn.after`: a member that completed a task retires once its turn is over, if it holds no other open task and
   * its worktree is clean and pushed. A member that is blocked is looked at again after a while, and at the end of its
   * next turn.
   */
  async onTurnEnd(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>): Promise<void> {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || meta.label === ORCHESTRATOR_LABEL) return;
    const teamId = this.deps.store.idOf(meta.teamId);
    if (!this.pending.has(this.key(teamId, meta.label))) return;
    const team = this.deps.store.get(teamId);
    if (!team?.members.some(m => m.label === meta.label && m.agentId === agent.id)) return;
    await this.attempt(paseo, teamId, meta.label);
  }

  private async attempt(paseo: PaseoApi, teamId: string, label: string): Promise<void> {
    const key = this.key(teamId, label);
    this.rechecks.get(key)?.();
    this.rechecks.delete(key);
    const pending = this.pending.get(key);
    const team = this.deps.store.get(teamId);
    const roster = team?.members.find(m => m.label === label);
    if (!pending || !team || !roster || !team.charter || retireOf(team.charter, label, roster.roleKind) !== 'auto') {
      this.pending.delete(key);
      return;
    }
    if (this.deps.tasks.openTasksOf(teamId, label).length) return;
    const hold = this.holdReason(team, label);
    if (hold) {
      // Held quietly: nothing is told, and it is looked at again until the hold lifts (a keep-open member is looked at again at the end of its next turn, not on a timer).
      if (hold.permanent) return;
      this.rechecks.set(key, this.schedule(() => {
        this.rechecks.delete(key);
        this.attempt(paseo, teamId, label).catch(error => this.log(`retire check of ${label} failed: ${(error as Error).message}`));
      }, this.deps.recheckMs ?? RECHECK_MS));
      return;
    }

    const outcome = await this.retire(paseo, teamId, label, { cause: 'finished', summary: pending.summary, pr: pending.pr });
    if (outcome.retired) {
      this.pending.delete(key);
      // The completion already told the orchestrator the result, and a closing member retiring is what the charter promised: it only
      // hears of the retire when something is off (a kept worktree, tasks canceled). HISTORY.md and `resume_member` have the rest.
      if (outcome.worktree === 'kept' || outcome.paneLeftOpen || outcome.openTasks?.length) await this.deps.tasks.notifyOrchestrator(paseo, team, `[team] ${outcome.message}`);
      else this.log(`${label} retired after its task: ${outcome.message}`);
      return;
    }
    if (!outcome.reason) return;
    if (pending.blocked !== outcome.reason) {
      pending.blocked = outcome.reason;
      await this.deps.tasks.notifyOrchestrator(paseo, team, `[team] ${label} finished but stays open: ${outcome.reason}. It retires once that is fixed.`);
    }
    const recheck = () => {
      this.rechecks.delete(key);
      this.attempt(paseo, teamId, label).catch(error => this.log(`retire check of ${label} failed: ${(error as Error).message}`));
    };
    this.rechecks.set(key, this.schedule(recheck, this.deps.recheckMs ?? RECHECK_MS));
  }

  /**
   * Why a member that retires when done stays for now, when work may still reach it: the orchestrator marked it keep-open, a
   * follow-up is recorded for it, or a member it checks, is checked by or talks to still holds open tasks (a reviewer gets the
   * fixes back, a coder gets the review). `retire_member` ignores all of this.
   */
  private holdReason(team: Team, label: string): { why: string; permanent?: boolean } | undefined {
    const notes = this.deps.notes;
    if (notes?.keepOpen(team.id, label)) return { why: 'marked keep-open', permanent: true };
    const followUps = notes?.followUpsFor(team.id, label) ?? [];
    if (followUps.length) return { why: `follow-up ${followUps.map(f => f.id).join(', ')} is recorded for it` };
    const busy = (team.charter ? linksOf(team.charter, label) : []).filter(peer => team.members.some(m => m.label === peer) && this.deps.tasks.openTasksOf(team.id, peer).length > 0);
    if (busy.length) return { why: `${busy.join(', ')} still has open tasks and may send it work` };
    return undefined;
  }

  /* ---- retire ---- */

  /**
   * Retires `label`: checks its worktree is clean and pushed (else nothing closes and the outcome says why), records how to
   * resume it, closes its pane, archives its agent, removes its worktree and notes it in HISTORY.md. Telling the
   * orchestrator is the caller's: a tool returns the outcome, `onTurnEnd` queues it.
   */
  async retire(paseo: PaseoApi, teamId: string, label: string, options: { cause: Exclude<RetireCause, 'archived by hand'>; summary?: string; pr?: string; cancelOpenTasks?: boolean }): Promise<RetireOutcome> {
    const key = this.key(teamId, label);
    const kept = (reason: string, extra: Partial<RetireOutcome> = {}): RetireOutcome => ({ label, retired: false, reason, message: `${label} stays open: ${reason}.`, ...extra });
    const team = this.deps.store.get(teamId);
    const entry = team?.members.find(m => m.label === label);
    if (!team || !entry) return kept(`${label} is not on the team`);
    if (label === ORCHESTRATOR_LABEL) return kept('the orchestrator is not retired; end the team instead');
    if (this.busy.has(key)) return kept('it is being retired or resumed already');
    this.busy.add(key);
    try {
      const open = this.deps.tasks.openTasksOf(teamId, label).map(task => task.id);
      if (open.length && !options.cancelOpenTasks) return kept(`it still holds open tasks (${open.join(', ')}): finish or cancel them first`, { openTasks: open });

      const worktree = entry.worktree;
      const blocker = worktree ? await worktreeBlocker(worktree, this.cleanupOptions(team, label)) : undefined;
      if (blocker) return kept(blocker);

      const resume: ResumeInfo = {
        serverId: entry.serverId,
        agentId: entry.agentId,
        ...(entry.launchedAs ? { launchedAs: entry.launchedAs } : {}),
        ...(worktree ? { branch: worktree.branch } : {}),
        retiredAt: this.now().toISOString(),
        ...(options.summary ? { summary: options.summary } : {}),
      };
      // Recorded first: if the daemon dies after the agent is archived, the way back is on disk.
      this.markRetired(teamId, label, resume);
      const { problem, paneLeftOpen } = await this.closeAndArchive(paseo, team, entry);
      if (problem) {
        this.markActive(teamId, entry);
        return kept(problem);
      }
      this.forget(key);
      await this.deps.resumeNotes?.clearMember(teamId, label).catch(() => false);

      const canceled = open.length ? await this.deps.tasks.cancelOpenTasks(paseo, team, label, `${label} was retired before finishing this`) : [];
      const removal = worktree ? await this.removeWorktreeOf(paseo, team, label, worktree) : undefined;
      return this.record(team, entry, resume, { removal, pr: options.pr, openTasks: canceled, cause: options.cause, paneLeftOpen });
    } finally {
      this.busy.delete(key);
    }
  }

  /** The API that reaches a member's agent: `paseo` for one on this daemon, the connected host's client for one on another. */
  private async apiOf(paseo: PaseoApi, serverId: string): Promise<PaseoApi> {
    if (!this.deps.remote) return paseo;
    return this.deps.remote.hosts.apiFor(paseo, serverId);
  }

  /**
   * The pane closes first; a pane that cannot be closed (iTerm's `pane close` failed) does not keep the member on the team: the agent is
   * archived all the same and the outcome says the pane stayed open. Then the agent is archived (on its own host, for a member there:
   * it has no pane, and the watch of it ends); an agent that cannot be archived leaves the member as it was.
   */
  private async closeAndArchive(paseo: PaseoApi, team: Team, entry: RosterMember): Promise<{ problem?: string; paneLeftOpen?: string }> {
    const remote = isRemote(team, entry);
    let paneLeftOpen: string | undefined;
    if (!remote) {
      try {
        await this.deps.windows.close(entry.agentId, entry.paneSessionId);
      } catch (error) {
        paneLeftOpen = (error as Error).message.split('\n')[0]!.slice(0, 160);
        this.log(`${entry.label}: its pane ${entry.paneSessionId ?? ''} could not be closed (${paneLeftOpen}); retiring it anyway`);
      }
    }
    try {
      await (await this.apiOf(paseo, entry.serverId)).agents.ref(entry.agentId).archive();
    } catch (error) {
      // An agent Paseo no longer knows is gone already: nothing is left to archive, so the member retires (and can then be removed from the charter).
      if (/unknown agent/i.test((error as Error).message)) {
        this.log(`${entry.label}: its agent ${entry.agentId} is not known to Paseo any more; retiring the member without archiving`);
        if (remote) this.deps.remote?.stop(entry.agentId);
        return paneLeftOpen ? { paneLeftOpen } : {};
      }
      return { problem: `its agent could not be archived${remote ? ` on ${entry.host ?? entry.serverId}` : ''} (${(error as Error).message})` };
    }
    if (remote) this.deps.remote?.stop(entry.agentId);
    return paneLeftOpen ? { paneLeftOpen } : {};
  }

  private markRetired(teamId: string, label: string, resume: ResumeInfo): void {
    this.deps.store.update(teamId, team => {
      if (team.charter) markCharterMember(team.charter, label, 'retired', resume);
      team.members = team.members.filter(m => m.label !== label);
    });
  }

  private markActive(teamId: string, entry: RosterMember): void {
    this.deps.store.update(teamId, team => {
      if (!team.members.some(m => m.label === entry.label)) team.members.push(entry);
      if (team.charter) markCharterMember(team.charter, entry.label, 'active', undefined, entry);
    });
  }

  /**
   * Removes a worktree that holds nothing at risk: our own check of what is pushed first, then Paseo's archive of its
   * workspace, which removes the directory and refuses when git sees uncommitted changes. Branches stay.
   */
  private async removeWorktreeOf(paseo: PaseoApi, team: Team, label: string, worktree: WorktreeInfo): Promise<{ removed: boolean; reason?: string }> {
    const options = this.cleanupOptions(team, label);
    const blocker = await worktreeBlocker(worktree, options);
    if (blocker) return { removed: false, reason: blocker };
    if (!worktree.workspaceId) {
      const outcome = await removeWorktree(label, worktree, options);
      return { removed: outcome.removed, ...(outcome.reason ? { reason: outcome.reason } : {}) };
    }
    try {
      // The daemon also answers `removedDirectory` and `directoryLeftBehind`, which the SDK's type does not list.
      const result = await paseo.workspaces.archive(worktree.workspaceId) as { error: string | null; removedDirectory?: boolean; directoryLeftBehind?: { reason?: string } };
      if (result.removedDirectory || !existsSync(worktree.path)) return { removed: true };
      return { removed: false, reason: result.directoryLeftBehind?.reason ?? result.error ?? 'Paseo left the directory in place' };
    } catch (error) {
      return { removed: false, reason: `its workspace could not be archived: ${(error as Error).message}` };
    }
  }

  /** The record after a retire: HISTORY.md, and the outcome (whose message is what the orchestrator is told). */
  private record(team: Team, entry: RosterMember, resume: ResumeInfo, details: { removal?: { removed: boolean; reason?: string }; pr?: string; openTasks: string[]; cause: RetireCause; paneLeftOpen?: string }): RetireOutcome {
    const { removal, pr, cause, paneLeftOpen } = details;
    const label = entry.label;
    const worktree = entry.worktree;
    const where = [worktree ? `branch ${worktree.branch}` : undefined, pr ? `PR ${pr}` : undefined].filter(Boolean).join(', ');
    const worktreeNote = worktree && removal && !removal.removed ? ` Its worktree ${worktree.path} was kept: ${removal.reason}.` : '';
    const what = cause === 'finished' ? `finished${resume.summary ? `: ${resume.summary}` : ''}` : cause === 'archived by hand' ? 'was archived in Paseo' : `was retired (${cause})`;
    const tasks = cause === 'archived by hand' && details.openTasks.length
      ? ` It still holds ${details.openTasks.length === 1 ? 'a task' : 'tasks'} (${details.openTasks.join(', ')}): resume it to hand ${details.openTasks.length === 1 ? 'it' : 'them'} back, or task_cancel.`
      : details.openTasks.length ? ` Its open tasks (${details.openTasks.join(', ')}) were canceled.` : '';
    const message = `${label} ${what}. ${entry.paneSessionId ? paneLeftOpen ? `Its agent is archived, but its pane ${entry.paneSessionId} stayed open (it could not be closed: ${paneLeftOpen}): close it by hand` : 'Its pane is closed and its agent archived' : isRemote(team, entry) ? `Its agent on ${entry.host ?? entry.serverId} is archived` : 'Its agent is archived'}${worktree ? removal?.removed ? ' and its worktree removed' : ' (worktree kept)' : ''}${where ? `; ${where}` : ''}.${worktreeNote}${tasks} Resume it with resume_member (member "${label}").`;
    try {
      appendHistory(this.deps.store.folder(team.id), team.name, `${label} retired${cause === 'finished' ? '' : ` (${cause})`}${resume.summary ? `: ${resume.summary}` : ''}${where ? ` (${where})` : ''}. Resume: resume_member "${label}".${worktreeNote}`, this.now());
    } catch (error) {
      this.log(`could not write the history line of ${label}: ${(error as Error).message}`);
    }
    return {
      label, retired: true, message, worktree: worktree ? (removal?.removed ? 'removed' : 'kept') : 'none',
      ...(worktree ? { branch: worktree.branch } : {}), ...(pr ? { pr } : {}), ...(details.openTasks.length ? { openTasks: details.openTasks } : {}),
      ...(worktreeNote && removal?.reason ? { reason: removal.reason } : {}),
      ...(paneLeftOpen ? { paneLeftOpen } : {}),
    };
  }

  /* ---- archived by hand ---- */

  /**
   * `agent.archive.after` for a member the plugin did not retire (the user archived it in Paseo): the charter member is
   * marked `retired` with the same resume info, its worktree is removed if that loses nothing, and the orchestrator is
   * told. Its open tasks stay assigned to it: resume_member hands them back, or the orchestrator cancels them.
   */
  async onArchived(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>): Promise<void> {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || meta.label === ORCHESTRATOR_LABEL) return;
    const teamId = this.deps.store.idOf(meta.teamId);
    const team = this.deps.store.get(teamId);
    const entry = team?.members.find(m => m.label === meta.label && m.agentId === agent.id);
    const key = this.key(teamId, meta.label);
    if (!team || !entry) return;
    if (this.busy.has(key)) {
      // During a resume this is Paseo putting the agent back: it could not load it after the unarchive.
      this.archivedWhileBusy.add(key);
      return;
    }
    this.busy.add(key);
    try {
      this.forget(key);
      const resume: ResumeInfo = { serverId: entry.serverId, agentId: entry.agentId, ...(entry.launchedAs ? { launchedAs: entry.launchedAs } : {}), ...(entry.worktree ? { branch: entry.worktree.branch } : {}), retiredAt: this.now().toISOString() };
      this.markRetired(teamId, meta.label, resume);
      await this.deps.resumeNotes?.clearMember(teamId, meta.label).catch(() => false);
      const open = this.deps.tasks.openTasksOf(teamId, meta.label).map(task => task.id);
      const removal = entry.worktree ? await this.removeWorktreeOf(paseo, team, meta.label, entry.worktree) : undefined;
      const outcome = this.record(team, entry, resume, { removal, openTasks: open, cause: 'archived by hand' });
      this.log(`${meta.label}: archived by hand, marked retired`);
      await this.deps.tasks.notifyOrchestrator(paseo, team, `[team] ${outcome.message}`);
    } finally {
      this.busy.delete(key);
    }
  }

  /* ---- resume ---- */

  /**
   * Brings a retired member back: its worktree is made again on its own branch if it was removed, its Paseo agent is
   * unarchived (a message to an archived agent does it) with a prompt saying why, its tasks that are still open are
   * handed to it. No pane opens: the user opens one by clicking the member in the sidebar. The same for every provider.
   */
  async resume(paseo: PaseoApi, teamId: string, label: string, why?: string): Promise<ResumeOutcome> {
    const key = this.key(teamId, label);
    const team = this.deps.store.get(teamId);
    if (!team) throw new Error(`Team ${teamId} is not recorded.`);
    const rostered = team.members.find(m => m.label === label);
    if (rostered) {
      // Still listed as active, but its agent may be closed or errored: that is brought back, not refused.
      const revived = await this.deps.health?.revive(paseo, team, label);
      if (revived) return { label, agentId: revived.agentId, openTasks: revived.openTasks, message: revived.message };
      throw new Error(`${label} is on the team already (agent ${rostered.agentId}); give it work with task_send.`);
    }
    const planned = charterMemberOf(team.charter, label);
    if (!planned) throw new Error(`${label} is not on the charter, so there is nothing to resume.`);
    if (planned.state === 'retired' && !planned.resume) throw new Error(`${label} is retired but its session was not saved, so it cannot be resumed: start a fresh agent with amend_team replace.`);
    if (planned.state !== 'retired' || !planned.resume) throw new Error(`${label} is ${planned.state}, not retired${planned.state === 'planned' ? ': start it with launch_member' : ''}.`);
    if (this.busy.has(key)) throw new Error(`${label} is being retired or resumed right now.`);
    this.busy.add(key);
    this.archivedWhileBusy.delete(key);
    const { resume } = planned;
    let madeWorktree: WorktreeInfo | undefined;
    try {
      let worktree = planned.checkout;
      if (worktree && !existsSync(worktree.path)) {
        const plan = await planWorktree({ directory: worktree.repo, label, teamName: team.name, branch: worktree.branch }, this.git);
        madeWorktree = await createMemberWorktree(paseo, plan, { teamId: team.id, teamName: team.name, label, directory: worktree.repo });
        worktree = madeWorktree;
      }

      const remote = isRemote(team, resume);
      const api = await this.apiOf(paseo, resume.serverId);
      const ref = api.agents.ref(resume.agentId);
      await ref.refresh();
      const provider = ref.current()?.provider ?? planned.provider ?? 'opencode';
      const host = remote ? await this.deps.remote!.hosts.labelOf(paseo, resume.serverId) : undefined;
      const entry: RosterMember = {
        label, serverId: resume.serverId, agentId: resume.agentId, provider: baseProvider(provider),
        role: planned.role, ...(planned.kind ? { roleKind: planned.kind } : {}), ...(planned.model ? { model: planned.model } : {}),
        ...(worktree ? { worktree } : {}), ...(host ? { host } : {}), ...(remote && ref.cwd ? { cwd: ref.cwd } : {}), ...(resume.launchedAs ? { launchedAs: resume.launchedAs } : {}), addedAt: this.now().toISOString(),
      };
      this.deps.store.update(teamId, current => {
        current.members.push(entry);
        if (current.charter) markCharterMember(current.charter, label, 'active', undefined, entry);
        delete current.endedAt;
      });
      const text = `[team] You are back on the team "${team.name}", brought back by the orchestrator${why ? `: ${why}` : ''}. You retired after${resume.summary ? `: ${resume.summary}` : ' your earlier work'}. ${remote ? 'Your earlier instructions still hold.' : `Read ${this.deps.store.teamFilePath(teamId)} again.`}${worktree ? ` Your worktree is ${worktree.path} on the branch ${worktree.branch}.` : ''}`;
      let openTasks: string[];
      try {
        // Followed before it is told, so that the turn it starts is seen.
        if (remote) await this.deps.remote!.watch(paseo, this.deps.store.get(teamId)!, entry);
        openTasks = await this.deps.tasks.welcomeBack(paseo, this.deps.store.get(teamId)!, label, text);
      } catch (error) {
        if (remote) this.deps.remote?.stop(entry.agentId);
        this.deps.store.update(teamId, current => {
          current.members = current.members.filter(m => m.label !== label);
          if (current.charter) markCharterMember(current.charter, label, 'retired', resume);
        });
        throw new Error(`Could not bring ${label} back: ${(error as Error).message}`);
      }
      madeWorktree = undefined;
      if (!remote) void this.deps.namer?.rename(paseo, { agentId: resume.agentId, provider }, agentName(label, summarize(planned.role)));

      await ref.refresh();
      if (!remote) await this.panes.tag(paseo, team, entry).catch(() => undefined);
      await ref.refresh();
      if (this.archivedWhileBusy.delete(key) || ref.archivedAt) {
        // The queued message unarchived it, then Paseo could not load it and archived it again: it is not back.
        if (remote) this.deps.remote?.stop(entry.agentId);
        this.deps.store.update(teamId, current => {
          current.members = current.members.filter(m => m.label !== label);
          if (current.charter) markCharterMember(current.charter, label, 'retired', resume);
        });
        throw new Error(`Could not bring ${label} back: Paseo archived agent ${resume.agentId} again because it could not load it (see ~/.paseo/daemon.log and the opencode log, for example a "Conflicting Paseo tool definition").`);
      }
      const message = `${label} is back (agent ${resume.agentId}${host ? `, on ${host}` : ''})${worktree ? `, working in ${worktree.path} on ${worktree.branch}` : ''}.${openTasks.length ? ` Its open tasks were handed back: ${openTasks.join(', ')}.` : ''}`;
      return { label, agentId: resume.agentId, ...(worktree ? { worktree, branch: worktree.branch } : {}), openTasks, message };
    } catch (error) {
      if (madeWorktree?.workspaceId) await paseo.workspaces.archive(madeWorktree.workspaceId).catch(() => undefined);
      throw error;
    } finally {
      this.busy.delete(key);
    }
  }

  /**
   * A member the roster lists whose agent is dead and could not be reloaded (health.ts): the agent is archived like a retired member's and resumed, so
   * the same session comes back with its conversation, in its worktree on its branch, with its open tasks handed back. The worktree is never touched.
   * Nothing is left changed when it does not work: the member is on the roster as it was and `undefined` comes back, so a fresh member can replace it.
   */
  async restore(paseo: PaseoApi, team: Team, entry: RosterMember, why: string): Promise<ResumeOutcome | undefined> {
    const { label } = entry;
    const key = this.key(team.id, label);
    if (label === ORCHESTRATOR_LABEL || this.busy.has(key)) return undefined;
    const planned = charterMemberOf(team.charter, label);
    if (!planned) return undefined;
    this.busy.add(key);
    try {
      const resume: ResumeInfo = {
        serverId: entry.serverId, agentId: entry.agentId,
        ...(entry.launchedAs ? { launchedAs: entry.launchedAs } : {}),
        ...(entry.worktree ? { branch: entry.worktree.branch } : {}),
        retiredAt: this.now().toISOString(),
      };
      this.markRetired(team.id, label, resume);
      if (entry.worktree) this.deps.store.update(team.id, current => { const member = current.charter && charterMemberOf(current.charter, label); if (member) member.checkout = entry.worktree; });
      const { problem } = await this.closeAndArchive(paseo, team, entry);
      if (problem) {
        this.markActive(team.id, entry);
        return undefined;
      }
    } finally {
      this.busy.delete(key);
    }
    try {
      return await this.resume(paseo, team.id, label, `its agent had stopped (${why}); this is the same session, with its conversation`);
    } catch (error) {
      this.log(`${label}: its session could not be resumed: ${(error as Error).message}`);
      const current = this.deps.store.get(team.id);
      if (current && !current.members.some(m => m.label === label)) this.markActive(team.id, entry);
      return undefined;
    }
  }

  /* ---- team end ---- */

  /**
   * Winds the team down: every member retires under the same checks (its open tasks are canceled), what could not be closed
   * is reported, and when nothing is left the team's workspace is archived with the orchestrator in it. A team with members
   * that stay is left running, so they can be fixed and the team ended again. `archiveAfterMs` delays the archive of the
   * workspace, for a caller that runs inside the orchestrator it archives.
   */
  async endTeam(paseo: PaseoApi, teamId: string, options: { archiveAfterMs?: number; confirmAlwaysOn?: boolean } = {}): Promise<EndTeamOutcome> {
    const team = this.deps.store.get(teamId);
    if (!team) throw new Error(`Team ${teamId} is not recorded.`);
    // An always-on orchestrator is meant to run for good: ending it takes the user's yes, said by the caller (`--yes`, or the tool's flag).
    if (isAlwaysOn(team) && !options.confirmAlwaysOn) throw new Error(alwaysOnEndRefusal(team));
    const outcomes: RetireOutcome[] = [];
    for (const member of team.members.filter(m => m.label !== ORCHESTRATOR_LABEL)) {
      outcomes.push(await this.retire(paseo, teamId, member.label, { cause: 'team ended', cancelOpenTasks: true, summary: this.lastSummary(teamId, member.label) }));
    }
    const kept = outcomes.filter(o => !o.retired).map(o => ({ label: o.label, reason: o.reason ?? 'unknown' }));
    const worktreesKept = outcomes.filter(o => o.retired && o.worktree === 'kept').map(o => ({ label: o.label, ...(o.reason ? { reason: o.reason } : {}) }));
    let workspaceArchived = false;
    if (kept.length === 0) {
      this.deps.store.update(teamId, current => { current.endedAt = this.now().toISOString(); });
      // The orchestrator's session is not a member of the roster (an adopted one is the user's own): its note goes with the team.
      if (!(await this.deps.resumeNotes?.clearTeam(teamId).catch(() => false) ?? true)) this.log(`resume notes of ${team.name}: a removal failed; it stays recorded and the periodic sweep tries again`);
      try {
        appendHistory(this.deps.store.folder(teamId), team.name, `team ended: ${outcomes.length} member${outcomes.length === 1 ? '' : 's'} retired${worktreesKept.length ? `; worktrees kept: ${worktreesKept.map(o => o.label).join(', ')}` : ''}.`, this.now());
      } catch (error) {
        this.log(`could not write the history line: ${(error as Error).message}`);
      }
      const archive = async () => {
        try {
          await paseo.workspaces.archive(team.workspaceId);
        } catch (error) {
          this.log(`could not archive the workspace of ${team.name}: ${(error as Error).message}`);
        }
      };
      if (options.archiveAfterMs) this.schedule(() => void archive(), options.archiveAfterMs);
      else await archive();
      workspaceArchived = true;
    }
    return { closed: outcomes.filter(o => o.retired).map(o => o.label), kept, worktreesKept, workspaceArchived };
  }

  /** The result a member last reported, for its resume line. */
  private lastSummary(teamId: string, label: string): string | undefined {
    const done = this.deps.tasks.store.list(teamId, { to: label, states: ['TASK_STATE_COMPLETED'] })[0];
    return done ? oneSentence(messageText(done.status.message)) : undefined;
  }
}
