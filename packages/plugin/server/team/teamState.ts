// The durable state of a team, kept by the plugin so the orchestrator never rebuilds it from git or from its own memory: per member
// its task, worktree, branch, PR, last activity and agent status; for the team the decisions still open, the merge order and the
// follow-ups the orchestrator recorded. What the orchestrator records is in state.json (the team's folder) and survives a restart
// and a compaction; the rest is read from the roster, the task store and Paseo when asked. STATE.md is the same text, for a person
// or an agent that has no tool: it is rewritten (never polled) a moment after something changed.
import { holds, readHung } from './hungFile';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { PaseoApi } from '@getpaseo/client';
import { modelRefusal, NO_LIST, type AllowedModels } from '../models';
import { isTerminalState, messageText, type Task, toTaskStateName, writtenAt } from '../protocol';
import type { RosterMember, Team, WorktreeInfo } from '../model';
import { ORCHESTRATOR_LABEL, writeFileAtomic } from '../shared';
import type { TaskService } from '../tasks';
import { describeUsage, type Metrics } from '../metrics';
import type { TeamStore } from './store';
import { buildSnapshotFile, FOR_USER, PR_URL, prLinks } from './snapshotBuild';
import { SNAPSHOT_FILE, type SnapshotFile } from './snapshotFile';
import type { PrStates } from './prStates';

export const TEAM_STATE_TOOL = 'team_state';

const AGENT_STATUS_WAIT_MS = 3_000;
const WRITE_DEBOUNCE_MS = 3_000;
const RESOLVED_KEPT = 8;

/** `needsUser`: the decision waits on the user's answer. One without it is the team's own record (a standing rule, a choice made). */
export interface Decision { id: string; text: string; at: string; needsUser?: true }
export interface FollowUp { id: string; text: string; for?: string; at: string }
export interface MemberNotes {
  /** A PR the orchestrator recorded; else the latest PR URL in the member's tasks is shown. */
  pr?: string;
  /** When the orchestrator cleared the PR (`pr: null`): the PRs the member's tasks named before it are not shown again; one a task names after it is. */
  prClearedAt?: string;
  /** The member stays open whatever the charter says, until this is cleared or the orchestrator retires it. */
  keepOpen?: boolean;
  note?: string;
}

interface Records {
  seq: number;
  decisions: Decision[];
  mergeOrder: string[];
  followUps: FollowUp[];
  /** The last few decisions and follow-ups closed, so a reader sees what was settled. */
  resolved: string[];
  members: Record<string, MemberNotes>;
}

/** What the orchestrator records through team_state; every field is optional. */
export interface StateUpdate {
  decisions?: { add?: Array<string | { text: string; needsUser?: boolean }>; resolve?: string[] };
  mergeOrder?: string[];
  followUps?: { add?: Array<{ text: string; for?: string }>; done?: string[] };
  member?: { label: string; pr?: string | null; keepOpen?: boolean; note?: string | null };
}

const OPEN_LISTED = 10;

const empty = (): Records => ({ seq: 0, decisions: [], mergeOrder: [], followUps: [], resolved: [], members: {} });

/** What the orchestrator recorded, per team, in `state.json`. Only a change writes it. */
export class TeamNotes {
  private readonly memory = new Map<string, Records>();

  /** `folder`: a team's folder. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string, private readonly now: () => string = () => new Date().toISOString()) {}

  /** The follow-ups recorded for the team, open and recently closed, as an id and its text. */
  followUps(teamId: string): Array<{ id: string; text: string }> {
    const records = this.read(teamId);
    const closed = records.resolved.flatMap(line => { const match = /^(F\d+): ([\s\S]*)$/.exec(line); return match ? [{ id: match[1]!, text: match[2]! }] : []; });
    return [...records.followUps.map(({ id, text }) => ({ id, text })), ...closed];
  }

  private file(teamId: string): string | undefined {
    return this.folder ? join(this.folder(teamId), 'state.json') : undefined;
  }

  read(teamId: string): Records {
    const cached = this.memory.get(teamId);
    if (cached) return cached;
    let records = empty();
    const file = this.file(teamId);
    if (file) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Records>;
        records = { ...empty(), ...parsed, members: { ...(parsed.members ?? {}) } };
      } catch {
        // no file yet, or unreadable: nothing recorded
      }
    }
    this.memory.set(teamId, records);
    return records;
  }

  private write(teamId: string, records: Records): void {
    this.memory.set(teamId, records);
    const file = this.file(teamId);
    if (file) writeFileAtomic(file, JSON.stringify(records, null, 2) + '\n');
  }

  keepOpen(teamId: string, label: string): boolean {
    return this.read(teamId).members[label]?.keepOpen === true;
  }

  followUpsFor(teamId: string, label: string): FollowUp[] {
    return this.read(teamId).followUps.filter(item => item.for === label);
  }

  /** Applies an update; returns what was recorded or closed, in words. Throws for a decision or follow-up that does not exist. */
  apply(teamId: string, update: StateUpdate, validMember: (label: string) => boolean = () => true): string[] {
    const records = structuredClone(this.read(teamId));
    const did: string[] = [];
    const close = (list: Array<{ id: string; text: string }>, what: string, ids: string[] | undefined) => {
      for (const wanted of ids ?? []) {
        const at = list.findIndex(item => item.id === wanted || item.text === wanted);
        if (at < 0) throw new Error(`No open ${what} ${wanted}. Open: ${list.slice(-OPEN_LISTED).map(item => item.id).join(', ') || 'none'}${list.length > OPEN_LISTED ? ` (the latest ${OPEN_LISTED} of ${list.length})` : ''}.`);
        const [item] = list.splice(at, 1);
        records.resolved = [...records.resolved, `${item.id}: ${item.text}`].slice(-RESOLVED_KEPT);
        did.push(`${item.id} closed`);
      }
    };
    const at = this.now();
    for (const item of update.decisions?.add ?? []) {
      const { text, needsUser } = typeof item === 'string' ? { text: item, needsUser: false } : item;
      const id = `D${++records.seq}`;
      records.decisions.push({ id, text, at, ...(needsUser ? { needsUser: true as const } : {}) });
      did.push(`${id} recorded`);
    }
    close(records.decisions, 'decision', update.decisions?.resolve);
    if (update.mergeOrder) {
      records.mergeOrder = update.mergeOrder;
      did.push('merge order set');
    }
    for (const item of update.followUps?.add ?? []) {
      if (item.for && item.for !== FOR_USER && !validMember(item.for)) throw new Error(`${item.for} is not a member of this team.`);
      const id = `F${++records.seq}`;
      records.followUps.push({ id, text: item.text, ...(item.for ? { for: item.for } : {}), at });
      did.push(`${id} recorded`);
    }
    close(records.followUps, 'follow-up', update.followUps?.done);
    if (update.member) {
      const { label, pr, keepOpen, note } = update.member;
      if (!validMember(label)) throw new Error(`${label} is not a member of this team.`);
      const notes: MemberNotes = { ...(records.members[label] ?? {}) };
      if (pr !== undefined) {
        if (pr === null || pr === '') {
          delete notes.pr;
          notes.prClearedAt = at;
        } else {
          notes.pr = pr;
          delete notes.prClearedAt;
        }
      }
      if (keepOpen !== undefined) keepOpen ? (notes.keepOpen = true) : delete notes.keepOpen;
      if (note !== undefined) note === null || note === '' ? delete notes.note : (notes.note = note);
      if (Object.keys(notes).length) records.members[label] = notes;
      else delete records.members[label];
      did.push(`${label} updated`);
    }
    if (did.length) this.write(teamId, records);
    return did;
  }
}

export type AgentStatus = 'running' | 'idle' | 'closed' | 'error' | 'initializing' | 'archived' | 'unknown';

export interface MemberView {
  label: string;
  role?: string;
  /** `active`: on the roster; `retired` and `planned`: on the charter only. */
  state: 'active' | 'retired' | 'planned';
  agent?: AgentStatus;
  /** The task it is on: the one it is working, else the oldest waiting; or its last finished one. */
  task?: { id: string; state: string; summary?: string; usage?: string };
  openTasks: number;
  worktree?: string;
  branch?: string;
  pr?: string;
  /** What the member has used, from the metrics (absent: none recorded). */
  usage?: string;
  lastActivityAt?: string;
  /** What the plugin told about it: its turn has run long with no change (census.ts). Shown only while its agent still runs. */
  hung?: string;
  keepOpen?: boolean;
  note?: string;
  /** Its model, when it is not on the user's allowed-models list (G9): it keeps running, and is flagged. */
  offList?: string;
}

export interface Snapshot {
  team: string;
  at: string;
  members: MemberView[];
  decisions: Decision[];
  mergeOrder: string[];
  followUps: FollowUp[];
  resolved: string[];
}

export interface TeamStateDeps {
  store: TeamStore;
  tasks: TaskService;
  notes: TeamNotes;
  /** What each member and task has used; absent: not shown. */
  metrics?: Pick<Metrics, 'agent' | 'task'>;
  /** The notices still waiting for the orchestrator (the permission requests among them are in snapshot.json). Absent: none. */
  notices?: { pending: (teamId: string) => string[] };
  /** The requests the team's members still wait on, read from Paseo (Needs you). Absent: only the notices. */
  pendingPermissions?: (paseo: PaseoApi, team: Team) => Promise<Array<{ member: string; text: string }>>;
  /** The user's allowed-models list (G9): a member on a model off it is flagged. Absent: none. */
  allowedModels?: () => AllowedModels;
  /** Whether a PR is open (cached `gh`): a PR that is not known to be open is not shown as a member's. Absent: every PR is shown. */
  prStates?: Pick<PrStates, 'isOpen' | 'refresh'>;
  /** The API that reaches a member's agent (a member on a connected host is reached through that host). Default: the daemon's own. */
  apiOf?: (paseo: PaseoApi, serverId: string) => Promise<PaseoApi>;
  now?: () => number;
  /** Runs `fn` after `ms`; returns a cancel. Default: an unreferenced timer. */
  schedule?: (fn: () => void, ms: number) => () => void;
  log?: (message: string) => void;
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

const firstLine = (text: string, max = 80) => {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export class TeamState {
  private readonly now: () => number;
  private readonly schedule: NonNullable<TeamStateDeps['schedule']>;
  private readonly log: (message: string) => void;
  private readonly writes = new Map<string, () => void>();
  private readonly written = new Map<string, string>();
  private readonly writtenFile = new Map<string, string>();
  /** A client for the daemon, from the last hook or tool call that had one: STATE.md is written with it. */
  private paseo?: PaseoApi;

  constructor(private readonly deps: TeamStateDeps) {
    this.now = deps.now ?? Date.now;
    this.schedule = deps.schedule ?? defaultSchedule;
    this.log = deps.log ?? (() => {});
  }

  statePath(teamId: string): string {
    return join(this.deps.store.folder(teamId), 'STATE.md');
  }

  /** The team's state as it is now. Never throws for a member whose agent cannot be reached: its status is `unknown`. */
  async snapshot(paseo: PaseoApi, team: Team): Promise<Snapshot> {
    this.paseo = paseo;
    const records = this.deps.notes.read(team.id);
    const labels = new Set<string>();
    for (const member of team.charter?.members ?? []) labels.add(member.label);
    for (const member of team.members) if (member.label !== ORCHESTRATOR_LABEL) labels.add(member.label);
    const events = this.deps.tasks.store.events(team.id).entries();
    // One batched question for every PR the members' records name; what could not be answered in time is hidden below.
    await this.deps.prStates?.refresh([...labels].flatMap(label => prLinks(label, records.members[label]?.pr, this.tasksSince(team.id, label, records.members[label])).map(link => link.url)));
    const members = await Promise.all([...labels].map(label => this.memberView(paseo, team, label, records.members[label], events)));
    return {
      team: team.name,
      at: new Date(this.now()).toISOString(),
      members,
      decisions: records.decisions,
      mergeOrder: records.mergeOrder,
      followUps: records.followUps,
      resolved: records.resolved,
    };
  }

  private async memberView(paseo: PaseoApi, team: Team, label: string, notes: MemberNotes | undefined, events: Array<{ timestamp: string; data: Record<string, unknown> }>): Promise<MemberView> {
    const roster = team.members.find(m => m.label === label);
    const planned = team.charter?.members.find(m => m.label === label);
    const state: MemberView['state'] = roster ? 'active' : planned?.state === 'retired' ? 'retired' : 'planned';
    const worktree: WorktreeInfo | undefined = roster?.worktree ?? planned?.checkout;
    const tasks = this.deps.tasks.store.list(team.id, { to: label });
    const open = tasks.filter(task => !isTerminalState(task.status.state));
    const rank = (task: Task) => (task.status.state === 'TASK_STATE_WORKING' ? 0 : task.status.state === 'TASK_STATE_SUBMITTED' ? 2 : 1);
    const current = [...open].sort((a, b) => rank(a) - rank(b))[0] ?? tasks[0];
    const named = notes?.pr ?? this.prOf(this.tasksSince(team.id, label, notes));
    const pr = named && (this.deps.prStates?.isOpen(named) ?? true) ? named : undefined;
    const agent = roster ? await this.statusOf(paseo, roster) : { status: undefined, updatedAt: undefined };
    let activity = Math.max(roster ? this.deps.tasks.lastActivityAt(roster.agentId) ?? 0 : 0, Date.parse(agent.updatedAt ?? '') || 0);
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].data.by === label) { activity = Math.max(activity, Date.parse(events[i].timestamp) || 0); break; }
    }
    const moved = roster ? Math.max(Date.parse(agent.updatedAt ?? '') || 0, this.deps.tasks.lastActivityAt(roster.agentId) ?? 0) || undefined : undefined;
    const hung = roster ? readHung(this.deps.store.folder(team.id)).find(r => r.label === label && holds(r, { agentId: roster.agentId, running: agent.status === 'running', moved })) : undefined;
    const taskUsage = current ? this.deps.metrics?.task(team.id, current.id) : undefined;
    const usage = this.deps.metrics?.agent(team.id, label);
    return {
      label,
      ...(planned?.role || roster?.role ? { role: firstLine(planned?.role || roster?.role || '', 60) } : {}),
      state,
      ...(agent.status ? { agent: agent.status } : {}),
      ...(current ? { task: { id: current.id, state: toTaskStateName(current.status.state), ...(this.summaryOf(current) ? { summary: this.summaryOf(current) } : {}), ...(taskUsage ? { usage: describeUsage(taskUsage) } : {}) } } : {}),
      openTasks: open.length,
      ...(worktree ? { worktree: worktree.path, branch: worktree.branch } : {}),
      ...(pr ? { pr } : {}),
      ...(usage ? { usage: describeUsage(usage) } : {}),
      ...(activity ? { lastActivityAt: new Date(activity).toISOString() } : {}),
      ...(hung ? { hung: hung.line } : {}),
      ...(notes?.keepOpen ? { keepOpen: true } : {}),
      ...(notes?.note ? { note: notes.note } : {}),
      ...(this.offList(roster?.model ?? planned?.model, roster?.provider ?? planned?.provider) ? { offList: (roster?.model ?? planned?.model)! } : {}),
    };
  }

  private offList(model: string | undefined, provider: string | undefined): boolean {
    try {
      return Boolean(model) && modelRefusal(model, this.deps.allowedModels?.() ?? NO_LIST, undefined, provider) !== undefined;
    } catch {
      return false;
    }
  }

  private summaryOf(task: Task): string | undefined {
    const text = messageText(task.history?.[0]);
    return text ? firstLine(text) : undefined;
  }

  /**
   * A member's tasks, newest first. After `pr: null`, only what was written after it is left in them: a message or artifact stamped
   * before it (or not stamped, so older than this) is dropped, so a later update to the same task does not bring back the cleared PR.
   */
  private tasksSince(teamId: string, label: string, notes: MemberNotes | undefined): Task[] {
    const tasks = this.deps.tasks.store.list(teamId, { to: label });
    const cleared = Date.parse(notes?.prClearedAt ?? '');
    if (Number.isNaN(cleared)) return tasks;
    const after = (item: { metadata?: Record<string, unknown> }) => (writtenAt(item) ?? 0) > cleared;
    return tasks.flatMap(task => {
      const artifacts = (task.artifacts ?? []).filter(after);
      const history = (task.history ?? []).filter(after);
      const message = task.status.message && after(task.status.message) ? task.status.message : undefined;
      if (!artifacts.length && !history.length && !message) return [];
      const { message: _dropped, ...status } = task.status;
      return [{ ...task, artifacts, history, status: { ...status, ...(message ? { message } : {}) } }];
    });
  }

  /** The newest PR URL in the member's tasks: an artifact first, else the text of a task's messages. */
  private prOf(tasks: Task[]): string | undefined {
    for (const task of tasks) {
      for (const artifact of task.artifacts ?? []) {
        for (const part of artifact.parts) {
          const found = PR_URL.exec(part.url ?? '') ?? PR_URL.exec(part.text ?? '');
          if (found) return found[0];
        }
      }
      const found = PR_URL.exec([messageText(task.status.message), ...(task.history ?? []).map(message => messageText(message))].join('\n'));
      if (found) return found[0];
    }
    return undefined;
  }

  private async statusOf(paseo: PaseoApi, member: RosterMember): Promise<{ status?: AgentStatus; updatedAt?: string }> {
    try {
      const api = this.deps.apiOf ? await this.deps.apiOf(paseo, member.serverId) : paseo;
      const ref = api.agents.ref(member.agentId);
      await Promise.race([ref.refresh(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), AGENT_STATUS_WAIT_MS).unref?.())]);
      const updatedAt = ref.current()?.updatedAt;
      if (ref.archivedAt) return { status: 'archived', ...(updatedAt ? { updatedAt } : {}) };
      const status = ref.status as AgentStatus | undefined;
      return { status: status ?? 'unknown', ...(updatedAt ? { updatedAt } : {}) };
    } catch {
      return { status: 'unknown' };
    }
  }

  /**
   * The snapshot as text. With `relativeTo`, times also read "(3m ago)"; STATE.md leaves them out so it only changes when something does.
   * `notes: false`: the team's own notes (decisions that do not wait on the user) are a count, not a list; they are a log that is written and read only on request.
   */
  render(snapshot: Snapshot, relativeTo?: number, { notes = true }: { notes?: boolean } = {}): string {
    const when = (iso: string) => {
      const minute = iso.slice(0, 16).replace('T', ' ') + 'Z';
      if (relativeTo === undefined) return minute;
      const ago = Math.max(0, Math.round((relativeTo - Date.parse(iso)) / 60_000));
      return `${minute} (${ago < 60 ? `${ago}m` : `${Math.round(ago / 60)}h`} ago)`;
    };
    const lines = [`# Team state: ${snapshot.team}${relativeTo === undefined ? '' : ` (now ${snapshot.at.slice(0, 16).replace('T', ' ')}Z)`}`, '', '## Members'];
    for (const m of snapshot.members) {
      const head = m.state === 'active' ? `${m.label} [${m.agent ?? 'unknown'}]` : `${m.label} (${m.state}${m.state === 'retired' ? ': resume_member to bring it back' : ': launch_member to start it'})`;
      const parts = [
        m.task ? `${m.task.id} ${m.task.state}${m.task.summary ? ` "${m.task.summary}"` : ''}${m.openTasks > 1 ? ` +${m.openTasks - 1} open` : ''}` : 'no task',
        ...(m.branch ? [`branch ${m.branch}`] : []),
        ...(m.worktree ? [`wt ${m.worktree}`] : []),
        ...(m.pr ? [`PR ${m.pr}`] : []),
        ...(m.lastActivityAt ? [`active ${when(m.lastActivityAt)}`] : []),
        ...(m.hung ? [`hung?: ${m.hung}`] : []),
        ...(m.keepOpen ? ['keep-open'] : []),
        ...(m.note ? [`note: ${m.note}`] : []),
        ...(m.offList ? [`model ${m.offList} is not on the allowed-models list (it keeps running; new launches use the list)`] : []),
      ];
      lines.push(`- ${head}: ${parts.join(' · ')}`);
      if (m.task?.usage) lines.push(`    ${m.task.id} used: ${m.task.usage}`);
      if (m.usage) lines.push(`    total used: ${m.usage}`);
    }
    const shown = notes ? snapshot.decisions : snapshot.decisions.filter(d => d.needsUser);
    const hidden = snapshot.decisions.length - shown.length;
    const decisions = shown.map(d => `- ${d.id}${d.needsUser ? ' [needs the user]' : ''}: ${d.text}`);
    if (hidden) decisions.push(`- ${hidden} ${hidden === 1 ? 'note' : 'notes'} (the team's own record, not shown); pass notes: true to read ${hidden === 1 ? 'it' : 'them'}`);
    lines.push('', notes ? '## Open decisions' : '## Open decisions and notes', ...(decisions.length ? decisions : ['- none']));
    lines.push('', '## Merge order', snapshot.mergeOrder.length ? snapshot.mergeOrder.map((item, i) => `${i + 1}. ${item}`).join('  ') : 'not set');
    lines.push('', '## Follow-ups', ...(snapshot.followUps.length ? snapshot.followUps.map(f => `- ${f.id}${f.for ? ` [for ${f.for}]` : ''}: ${f.text}`) : ['- none']));
    if (snapshot.resolved.length) {
      const closedIds = snapshot.resolved.map(entry => entry.split(':')[0]);
      lines.push('', notes ? `Recently closed: ${snapshot.resolved.join(' | ')}` : `Recently closed: ${closedIds.join(', ')} (their text is not shown; pass notes: true to read it)`);
    }
    return lines.join('\n') + '\n';
  }

  /** Something about the team changed: STATE.md is rewritten in a moment (once for a burst), if its text changed. */
  touch(paseo: PaseoApi | undefined, teamId: string): void {
    if (paseo) this.paseo = paseo;
    if (this.writes.has(teamId)) return;
    this.writes.set(teamId, this.schedule(() => {
      this.writes.delete(teamId);
      void this.writeNow(teamId).catch(error => this.log(`could not write STATE.md of ${teamId}: ${(error as Error).message}`));
    }, WRITE_DEBOUNCE_MS));
  }

  snapshotFilePath(teamId: string): string {
    return join(this.deps.store.folder(teamId), SNAPSHOT_FILE);
  }

  /** snapshot.json (docs/snapshot.md): the same state as STATE.md and the team's other records, for a reader that is not an agent. */
  fileOf(team: Team, view: Snapshot, pendingPermissions: Array<{ member: string; text: string }> = []): SnapshotFile {
    const records = this.deps.notes.read(team.id);
    return buildSnapshotFile({
      team,
      view,
      tasksOf: label => this.tasksSince(team.id, label, records.members[label]),
      recordedPr: label => records.members[label]?.pr,
      prShown: url => this.deps.prStates?.isOpen(url) ?? true,
      notices: this.deps.notices?.pending(team.id) ?? [],
      usageOf: label => this.deps.metrics?.agent(team.id, label),
      pendingPermissions,
      now: () => (this.deps.now ?? Date.now)(),
      metricsText: () => { try { return readFileSync(join(this.deps.store.folder(team.id), 'metrics.jsonl'), 'utf8'); } catch { return ''; } },
    });
  }

  /** Writes STATE.md and snapshot.json, each only if what it says changed (the file's `generatedAt` alone does not count). */
  async writeNow(teamId: string): Promise<void> {
    const team = this.deps.store.get(teamId);
    if (!team || team.endedAt || !this.paseo) return;
    const view = await this.snapshot(this.paseo, team);
    const text = this.render(view);
    if (this.written.get(teamId) !== text) {
      this.written.set(teamId, text);
      writeFileAtomic(this.statePath(teamId), text);
    }
    try {
      const foreign = await this.deps.pendingPermissions?.(this.paseo, team).catch(() => []);
      const file = this.fileOf(team, view, foreign);
      const body = JSON.stringify({ ...file, generatedAt: '' });
      if (this.writtenFile.get(teamId) !== body) {
        writeFileAtomic(this.snapshotFilePath(teamId), JSON.stringify(file, null, 2) + '\n');
        this.writtenFile.set(teamId, body);
      }
    } catch (error) {
      this.log(`could not write ${SNAPSHOT_FILE} of ${teamId}: ${(error as Error).message}`);
    }
  }
}
