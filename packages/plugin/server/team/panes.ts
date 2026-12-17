// A member's iTerm pane: opened again whenever its agent is back and its pane is not. The panes are gone after a restart of the Paseo
// daemon (it closes every iTerm session it started) while team.json still names them, so a recorded pane id means nothing until
// `pane list` shows it. Used after an unarchive (resume), after a reload that healed a dead agent, and by the sweep that runs once
// when the plugin starts and meets its first Paseo client.
import type { PaseoApi } from '@getpaseo/client';
import { charterMemberOf, isAdopted, isRemote, type RosterMember, type Team } from '../model';
import { ORCHESTRATOR_LABEL } from '../shared';
import { teamMetaValue } from './meta';
import { isOpencode } from './providers';
import type { TeamStore } from './store';
import type { WindowManager } from './windows';

/** A sweep that could not look at the panes (iTerm not reachable) tries again no sooner than this. */
const RETRY_SWEEP_MS = 60_000;

export interface PanesDeps {
  store: TeamStore;
  windows: Pick<WindowManager, 'open'> & Partial<Pick<WindowManager, 'list'>>;
  /** The `openPanes` setting; absent: panes are opened. */
  openPanes?: () => Promise<boolean>;
  now?: () => number;
  log?: (message: string) => void;
}

export interface PaneResult {
  paneId: string;
  /** False: the recorded pane is still there. */
  opened: boolean;
}

export class Panes {
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<PaneResult | undefined>>();
  private swept = false;
  private lastTry = 0;

  constructor(private readonly deps: PanesDeps) {
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
  }

  /** Whether this member gets a pane at all: a local opencode member (the orchestrator only of a spawned team: an adopted one is the user's own session), and the setting says yes. */
  private async wanted(team: Team, entry: RosterMember): Promise<boolean> {
    if ((entry.label === ORCHESTRATOR_LABEL && isAdopted(team)) || isRemote(team, entry) || !isOpencode(entry.provider)) return false;
    return (await (this.deps.openPanes?.() ?? true)) !== false;
  }

  /**
   * Where the member works: its worktree, else its agent's directory, else the team's. `cwd` overrides (a resume that just made
   * the worktree again).
   */
  private async directoryOf(paseo: PaseoApi, team: Team, entry: RosterMember, cwd?: string): Promise<string> {
    if (cwd) return cwd;
    if (entry.worktree?.path) return entry.worktree.path;
    const ref = paseo.agents.ref(entry.agentId);
    try { await ref.refresh(); } catch { /* the cwd it already has, if any */ }
    return ref.cwd ?? team.directory;
  }

  /**
   * The member's pane, opened when there is none: a recorded pane id counts only if `pane list` shows it. When the list cannot be
   * read the recorded pane is believed (a second pane beside a live one is worse than none), and no recorded pane is opened.
   * Never throws: a pane is a convenience, and the caller carries on without it.
   */
  async ensure(paseo: PaseoApi, team: Team, entry: RosterMember, options: { cwd?: string; force?: boolean } = {}): Promise<PaneResult | undefined> {
    const key = `${team.id}:${entry.label}`;
    const running = this.inFlight.get(key);
    if (running) return running;
    const work = this.ensureNow(paseo, team, entry, options).catch(error => {
      this.log(`${entry.label}: could not reopen its pane: ${(error as Error).message}`);
      return undefined;
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    return work;
  }

  private async ensureNow(paseo: PaseoApi, team: Team, entry: RosterMember, options: { cwd?: string; force?: boolean }): Promise<PaneResult | undefined> {
    const label = entry.label;
    const meta = { teamId: team.id, label };
    if (!(await this.wanted(team, entry))) {
      if (!isRemote(team, entry) && !(label === ORCHESTRATOR_LABEL && isAdopted(team))) await paseo.agents.ref(entry.agentId).setMetadata({ team: teamMetaValue(meta) });
      return undefined;
    }
    const recorded = this.deps.store.get(team.id)?.members.find(m => m.label === label)?.paneSessionId ?? entry.paneSessionId;
    if (recorded && !options.force) {
      const live = await this.deps.windows.list?.();
      if (!live || live.has(recorded)) return { paneId: recorded, opened: false };
    }
    await paseo.agents.ref(entry.agentId).setMetadata({ team: teamMetaValue(meta) });
    const paneId = await this.deps.windows.open(paseo, { agentId: entry.agentId, group: team.id, title: label, cwd: await this.directoryOf(paseo, team, entry, options.cwd), ...(label === ORCHESTRATOR_LABEL ? { spawn: true } : {}) });
    if (!paneId) return undefined;
    this.deps.store.update(team.id, current => {
      const onRoster = current.members.find(m => m.label === label);
      if (onRoster) onRoster.paneSessionId = paneId;
      const onCharter = charterMemberOf(current.charter, label);
      if (onCharter) onCharter.paneSessionId = paneId;
    });
    await paseo.agents.ref(entry.agentId).setMetadata({ team: teamMetaValue({ ...meta, paneSessionId: paneId }) });
    this.log(`${label}: pane ${paneId} opened`);
    return { paneId, opened: true };
  }

  /**
   * Every active local opencode member whose agent is up and whose pane is gone gets one, once per plugin start (a restart of the
   * daemon closes the panes and restarts the plugin with it). Members whose agent is closed are left to the health check, which
   * reloads them and opens their pane then. Returns the labels that got a pane.
   */
  async sweepOnce(paseo: PaseoApi): Promise<string[]> {
    if (this.swept || this.now() - this.lastTry < RETRY_SWEEP_MS) return [];
    this.lastTry = this.now();
    if ((await (this.deps.openPanes?.() ?? true)) === false) { this.swept = true; return []; }
    if (!(await this.deps.windows.list?.())) return [];
    this.swept = true;
    const opened: string[] = [];
    for (const team of this.deps.store.list()) {
      if (team.endedAt) continue;
      for (const entry of team.members) {
        if (!(await this.wanted(team, entry))) continue;
        try {
          const ref = paseo.agents.ref(entry.agentId);
          await ref.refresh();
          if (ref.archivedAt || (ref.status !== 'idle' && ref.status !== 'running')) continue;
        } catch {
          continue;
        }
        const result = await this.ensure(paseo, team, entry);
        if (result?.opened) opened.push(`${team.id}/${entry.label}`);
      }
    }
    if (opened.length) this.log(`reopened the missing panes: ${opened.join(', ')}`);
    return opened;
  }
}
