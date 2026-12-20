// A member's iTerm pane. The plugin opens none on its own: not at launch, resume, replace, self-heal or after a restart of the
// Paseo daemon. A pane opens when the user clicks the member in the sidebar (`show`: opened, or brought to the front when one is
// open already), whatever the member's state; a closed or retired member's last session is shown read-only and its agent is never run.
// The daemon closes every iTerm session it started when it restarts while team.json still names them, so a recorded pane id means
// nothing until `pane list` shows it.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PaseoApi } from '@getpaseo/client';
import { z } from 'zod';
import { defineRpc } from '@getpaseo/plugin';
import { charterMemberOf, isAdopted, isRemote, type RosterMember, type Team } from '../model';
import { ORCHESTRATOR_LABEL } from '../shared';
import { teamMetaValue } from './meta';
import { baseProvider, isOpencode } from './providers';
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
    /** One line for the user when what opened is not the live session (a snapshot of a member on another host). */
    note: z.string().optional(),
  }),
});
export type ShownPane = z.output<typeof openPaneRpc.output>;

export interface PanesDeps {
  store: TeamStore;
  windows: Pick<WindowManager, 'open' | 'list' | 'focus'> & Partial<Pick<WindowManager, 'openFile' | 'openCommand' | 'close'>>;
  /** A remote member's last turns as text (its session cannot be attached to from here): what its pane shows. */
  remoteText?: (paseo: PaseoApi, team: Team, member: RosterMember, host: string) => Promise<string>;
  exists?: (path: string) => boolean;
  log?: (message: string) => void;
}

const PAUSE = `printf 'Press Enter to close this pane. '; read -r _`;

/**
 * What a claude or codex member's pane runs: `paseo attach` for a running agent, `paseo logs` in a pager for a closed one. A failure (no
 * `paseo` on the PATH, no daemon) is printed in the pane and held until Enter, so the user reads why instead of a pane that closes at once.
 */
export function followCommand(agentId: string, readOnly: boolean): string[] {
  const failed = (what: string) => `printf '\\n%s\\n' "${what} failed (exit $s): is the Paseo CLI installed and the daemon running? Follow the member in Paseo instead."; ${PAUSE}`;
  const script = readOnly
    ? `f=$(mktemp) || exit 1; paseo logs "$1" >"$f" 2>&1; s=$?; if [ $s -eq 0 ]; then less -R "$f"; else cat "$f"; ${failed('paseo logs')}; fi; rm -f "$f"`
    : `paseo attach "$1"; s=$?; if [ $s -ne 0 ] && [ $s -ne 130 ]; then ${failed('paseo attach')}; fi`;
  return ['sh', '-c', script, 'sh', agentId];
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

  /**
   * A member on another Paseo host: its opencode server listens on that host's loopback, so nothing here can attach to it. A click opens
   * a read-only pane with a snapshot of its last turns (a fresh one each time; the one before is closed), and says what it is.
   */
  private async showRemote(paseo: PaseoApi, team: Team, entry: RosterMember): Promise<ShownPane> {
    const host = entry.host ?? entry.serverId;
    const { remoteText, windows } = this.deps;
    if (!remoteText || !windows.openFile) throw new Error(`${entry.label} runs on ${host}, another Paseo host: its session cannot be opened from this machine, follow it in Paseo on ${host}.`);
    const live = await windows.list();
    if (!live) throw new Error('iTerm is not reachable (is it running, and is the iterm-mcp CLI built?).');
    let text: string;
    try {
      text = await remoteText(paseo, team, entry, host);
    } catch (error) {
      throw new Error(`${entry.label} runs on ${host}, which did not answer (${(error as Error).message}): follow it in Paseo on ${host}.`);
    }
    if (entry.paneSessionId && live.has(entry.paneSessionId)) await windows.close?.(entry.agentId, entry.paneSessionId).catch(() => undefined);
    const folder = join(this.deps.store.folder(team.id), 'panes');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${entry.label.replace(/[^\w.-]/g, '_')}.txt`);
    writeFileSync(file, text);
    const paneId = await windows.openFile({ group: team.id, title: entry.label, cwd: team.directory, file });
    this.deps.store.update(team.id, current => {
      const onRoster = current.members.find(m => m.label === entry.label);
      if (onRoster) onRoster.paneSessionId = paneId;
    });
    this.log(`${entry.label}: pane ${paneId} opened with a snapshot of its session on ${host}, asked for by the user`);
    return { paneId, opened: true, readOnly: true, note: `${entry.label} runs on ${host}: this pane is a read-only snapshot of its last turns; follow it live in Paseo on ${host}.` };
  }

  /**
   * A claude or codex member has no opencode session to attach to, and a second `claude --resume` on a session the Paseo agent still holds
   * would write to it from two processes. So its pane follows the agent through Paseo itself: `paseo attach` (its history, then live) for an
   * agent that is running, `paseo logs` in a pager for a closed or retired one (nothing is restarted). Read only either way: the user
   * talks to the member through the orchestrator.
   */
  private async showForeign(paseo: PaseoApi, team: Team, label: string, view: { agentId: string; provider: string; cwd: string; readOnly: boolean; ref: ReturnType<PaseoApi['agents']['ref']> }): Promise<ShownPane> {
    const { windows } = this.deps;
    if (!windows.openCommand) throw new Error(`${label} is a ${baseProvider(view.provider)} member and this machine cannot open its pane (the iterm-mcp CLI is missing): follow it in Paseo.`);
    const command = followCommand(view.agentId, view.readOnly);
    const paneId = await windows.openCommand({ group: team.id, title: label, cwd: view.cwd, command });
    this.deps.store.update(team.id, current => {
      const onRoster = current.members.find(m => m.label === label);
      if (onRoster) onRoster.paneSessionId = paneId;
      const onCharter = charterMemberOf(current.charter, label);
      if (onCharter) onCharter.paneSessionId = paneId;
    });
    if (!view.readOnly) await view.ref.setMetadata({ team: teamMetaValue({ teamId: team.id, label, paneSessionId: paneId }) }).catch(() => undefined);
    this.log(`${label}: pane ${paneId} opened (${baseProvider(view.provider)} member, ${view.readOnly ? 'its last session, read only' : 'following it through Paseo'}), asked for by the user`);
    const kind = baseProvider(view.provider);
    return { paneId, opened: true, readOnly: true, note: view.readOnly ? `${label} is closed: showing its last session, read only` : `${label} is a ${kind} member: this pane follows its session live and is read only; ask the orchestrator to send it work.` };
  }

  private async showNow(paseo: PaseoApi, team: Team, label: string): Promise<ShownPane> {
    const entry = team.members.find(m => m.label === label);
    const charter = charterMemberOf(team.charter, label);
    if (label === ORCHESTRATOR_LABEL && isAdopted(team)) throw new Error(`The orchestrator of ${team.name} is your own session: the one you are in.`);
    const agentId = entry?.agentId ?? charter?.resume?.agentId ?? charter?.agentId;
    if (!agentId) throw new Error(`${label} is not a member of ${team.name}${charter ? ' that has been started' : ''}: there is no session to show.`);
    if (entry && isRemote(team, entry)) return this.showRemote(paseo, team, entry);
    const recorded = entry?.paneSessionId ?? charter?.paneSessionId;
    const live = await this.deps.windows.list();
    if (!live) throw new Error('iTerm is not reachable (is it running, and is the iterm-mcp CLI built?).');
    if (recorded && live.has(recorded)) {
      await this.deps.windows.focus(recorded);
      return { paneId: recorded, opened: false, readOnly: false };
    }

    const ref = paseo.agents.ref(agentId);
    await ref.refresh();
    // A member whose provider the roster and the charter do not name (inherited from the orchestrator's, retired since) is what its saved agent is.
    const provider = entry?.provider ?? charter?.provider ?? ref.current()?.provider;
    const readOnly = !entry || !!ref.archivedAt || ref.status === 'closed';
    const wanted = entry?.worktree?.path ?? ref.cwd ?? team.directory;
    const cwd = this.exists(wanted) ? wanted : team.directory;
    if (provider && !isOpencode(provider)) return this.showForeign(paseo, team, label, { agentId, provider, cwd, readOnly, ref });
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
