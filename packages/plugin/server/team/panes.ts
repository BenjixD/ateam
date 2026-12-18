// A member's iTerm pane. The plugin opens none on its own: not at launch, resume, replace, self-heal or after a restart of the
// Paseo daemon. A pane opens when the user clicks the member in the sidebar (`show`: opened, or brought to the front when one is
// open already), whatever the member's state; a closed or retired member's last session is shown read-only and its agent is never run.
// The daemon closes every iTerm session it started when it restarts while team.json still names them, so a recorded pane id means
// nothing until `pane list` shows it.
import { existsSync } from 'node:fs';
import type { PaseoApi } from '@getpaseo/client';
import { z } from 'zod';
import { defineRpc } from '@getpaseo/plugin';
import { charterMemberOf, isAdopted, isRemote, type RosterMember, type Team } from '../model';
import { ORCHESTRATOR_LABEL } from '../shared';
import { teamMetaValue } from './meta';
import { isOpencode } from './providers';
import type { TeamStore } from './store';
import type { WindowManager } from './windows';

/** `agent-teams team pane <team> <member>` (what a click on a member in the sidebar runs): the plugin in the daemon opens or focuses the pane. */
export const openPaneRpc = defineRpc({
  name: 'team.pane',
  input: z.object({ project: z.string().min(1), label: z.string().min(1) }),
  output: z.object({
    paneId: z.string(),
    /** False: a pane was open already and was brought to the front. */
    opened: z.boolean(),
    /** The member's agent is closed: its last session is shown as text, and the agent was not run. */
    readOnly: z.boolean(),
  }),
});
export type ShownPane = z.output<typeof openPaneRpc.output>;

export interface PanesDeps {
  store: TeamStore;
  windows: Pick<WindowManager, 'open' | 'list' | 'focus'>;
  exists?: (path: string) => boolean;
  log?: (message: string) => void;
}

export class Panes {
  private readonly log: (message: string) => void;
  private readonly exists: (path: string) => boolean;
  private readonly inFlight = new Map<string, Promise<ShownPane>>();

  constructor(private readonly deps: PanesDeps) {
    this.log = deps.log ?? (() => {});
    this.exists = deps.exists ?? existsSync;
  }

  /** Tells the agent which team and label it is (its metadata), and its pane when one is recorded. Opens nothing. */
  async tag(paseo: PaseoApi, team: Team, entry: RosterMember): Promise<void> {
    if (isRemote(team, entry) || (entry.label === ORCHESTRATOR_LABEL && isAdopted(team))) return;
    const recorded = this.deps.store.get(team.id)?.members.find(m => m.label === entry.label)?.paneSessionId ?? entry.paneSessionId;
    await paseo.agents.ref(entry.agentId).setMetadata({ team: teamMetaValue({ teamId: team.id, label: entry.label, ...(recorded ? { paneSessionId: recorded } : {}) }) });
  }

  /**
   * The member's pane in front of the user: the recorded one when `pane list` shows it, else a new one. A member whose agent is
   * closed or retired gets its last session as text (`readOnly`): nothing is restarted, unarchived or sent. Throws with the reason
   * when there is nothing to show.
   */
  show(paseo: PaseoApi, team: Team, label: string): Promise<ShownPane> {
    const key = `${team.id}:${label}`;
    const running = this.inFlight.get(key);
    if (running) return running;
    const work = this.showNow(paseo, team, label).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    return work;
  }

  private async showNow(paseo: PaseoApi, team: Team, label: string): Promise<ShownPane> {
    const entry = team.members.find(m => m.label === label);
    const charter = charterMemberOf(team.charter, label);
    if (label === ORCHESTRATOR_LABEL && isAdopted(team)) throw new Error(`The orchestrator of ${team.name} is your own session: the one you are in.`);
    const agentId = entry?.agentId ?? charter?.resume?.agentId ?? charter?.agentId;
    if (!agentId) throw new Error(`${label} is not a member of ${team.name}${charter ? ' that has been started' : ''}: there is no session to show.`);
    if (entry && isRemote(team, entry)) throw new Error(`${label} runs on ${entry.host ?? entry.serverId}: it has no pane on this machine.`);
    const provider = entry?.provider ?? charter?.provider;
    if (provider && !isOpencode(provider)) throw new Error(`${label} is a ${provider} member: only opencode sessions have a pane.`);

    const recorded = entry?.paneSessionId ?? charter?.paneSessionId;
    const live = await this.deps.windows.list();
    if (!live) throw new Error('iTerm is not reachable (is it running, and is the iterm-mcp CLI built?).');
    if (recorded && live.has(recorded)) {
      await this.deps.windows.focus(recorded);
      return { paneId: recorded, opened: false, readOnly: false };
    }

    const ref = paseo.agents.ref(agentId);
    await ref.refresh();
    const readOnly = !entry || !!ref.archivedAt || ref.status === 'closed';
    const wanted = entry?.worktree?.path ?? ref.cwd ?? team.directory;
    const cwd = this.exists(wanted) ? wanted : team.directory;
    // The orchestrator of a spawned team (`team start --spawn`) is the only orchestrator with a pane: an adopted one threw above.
    const spawn = label === ORCHESTRATOR_LABEL;
    const paneId = await this.deps.windows.open(paseo, { agentId, group: team.id, title: label, cwd, ...(readOnly ? { readOnly } : {}), ...(spawn ? { spawn } : {}) });
    if (!paneId) throw new Error(`${label} has no session to show yet.`);
    this.deps.store.update(team.id, current => {
      const onRoster = current.members.find(m => m.label === label);
      if (onRoster) onRoster.paneSessionId = paneId;
      const onCharter = charterMemberOf(current.charter, label);
      if (onCharter) onCharter.paneSessionId = paneId;
    });
    if (!readOnly) await ref.setMetadata({ team: teamMetaValue({ teamId: team.id, label, paneSessionId: paneId }) }).catch(() => undefined);
    this.log(`${label}: pane ${paneId} opened${readOnly ? ' (read only)' : ''}, asked for by the user`);
    return { paneId, opened: true, readOnly };
  }
}
