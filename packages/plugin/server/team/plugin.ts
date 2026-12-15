// What the plugin does on Paseo's hooks, with Paseo, the store and the iTerm CLI passed in so tests can fake them.
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent, PluginHookRequests, PluginHookResult, PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import type { AgentToolDefinition } from '@getpaseo/plugin/server';
import { markCharterMember } from '../teams/charter';
import { slugify, ORCHESTRATOR_LABEL } from '../shared';
import type { RosterMember, Team, WorktreeInfo } from '../projects';
import { readWorkspaceWorktree } from '../worktrees';
import { readTeamMeta, readWorkspaceTeam, teamMetaValue, type TeamMeta } from './meta';
import { buildTeamPrompt } from './prompt';
import type { TeamStore } from './store';
import type { PolicyProvider } from './policy';
import { baseProvider, ensureTeamProviders, isOpencode, toTeamProvider } from './providers';
import { approvalSetup, needsStrictSetup } from './setup';
import type { Retirer } from './retire';
import type { WindowManager } from './windows';

export interface PluginSettingsValues {
  templatesFolder: string;
  openPanes: boolean;
}

export interface TeamPluginDeps {
  store: TeamStore;
  windows: WindowManager;
  settings: () => Promise<PluginSettingsValues>;
  /** The tools an orchestrator gets on top of the member tools (charter approval, launching members). */
  orchestratorTools: (context: { templatesDir: () => Promise<string> }) => AgentToolDefinition[];
  /** The tools every team member gets (the task tools). */
  memberTools?: () => AgentToolDefinition[];
  templatesDir: () => Promise<string>;
  /** Retires a member the user archived in Paseo (design 6.4). */
  retirer?: Pick<Retirer, 'onArchived'>;
  log?: (message: string) => void;
  now?: () => Date;
}

type CreateRequest = PluginHookRequests['agent.create.before'];

export class TeamPlugin {
  /** Labels promised to agents being created, until their record is saved. */
  private readonly reserved = new Map<string, Set<string>>();
  /** Agents whose pane is being closed: closing and archiving an agent fire two hooks at once. */
  private readonly closing = new Set<string>();
  /** The check that the team providers are in the Paseo config, while one is running: agents created together share it. */
  private ensuring?: Promise<boolean>;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: TeamPluginDeps) {
    this.log = deps.log ?? (() => {});
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  /**
   * An agent created in a team's workspace joins the team: its `metadata.team` is set before it is saved. Every team member,
   * whoever created it, is switched to the team provider of its own provider, which has no Paseo orchestration tools.
   */
  async onCreateBefore(request: CreateRequest, paseo: PaseoApi): Promise<PluginHookResult<'agent.create.before'>> {
    let metadata = request.metadata;
    if (!readTeamMeta(metadata)) {
      const project = await this.workspaceTeam(request, paseo);
      if (!project) return undefined;
      const label = this.freeLabel(this.deps.store.idOf(project), request.config.title ?? '', request.config.provider);
      this.log(`agent created in the workspace of team ${project}: joins as ${label}`);
      metadata = { ...metadata, team: teamMetaValue({ project, label }) };
    }
    return {
      config: await this.teamConfig(request.config, paseo, readTeamMeta(metadata)!),
      ...(request.env ? { env: request.env } : {}),
      metadata,
    };
  }

  private async workspaceTeam(request: CreateRequest, paseo: PaseoApi): Promise<string | undefined> {
    if (!request.workspaceId) return undefined;
    const workspace = paseo.workspaces.ref(request.workspaceId);
    await workspace.refresh();
    return readWorkspaceTeam(workspace.metadata);
  }

  /**
   * The config on the member's team provider, with the provider settings the approval policy needs (setup.ts). Fails the
   * creation when the providers cannot be set up, or the policy cannot be applied to this member: a member must not start with
   * Paseo's tools, or able to act where the plugin would not see the request.
   */
  private async teamConfig(config: CreateRequest['config'], paseo: PaseoApi, meta: TeamMeta): Promise<CreateRequest['config']> {
    const provider = toTeamProvider(config.provider);
    if (!provider) {
      this.log(`provider ${config.provider} has no team provider: this member keeps Paseo's own agent tools`);
      return config;
    }
    try {
      const check = (this.ensuring ??= ensureTeamProviders(paseo).finally(() => { this.ensuring = undefined; }));
      if (await check) this.log('added the team providers to the Paseo config');
    } catch (error) {
      throw new Error(`agent-teams could not set up its team providers: ${(error as Error).message}`);
    }
    const charter = this.deps.store.get(this.deps.store.idOf(meta.project))?.charter;
    try {
      const setup = approvalSetup(baseProvider(provider) as PolicyProvider, config, needsStrictSetup(meta.label === ORCHESTRATOR_LABEL, charter?.approval));
      return { ...config, provider, ...(setup.modeId ? { modeId: setup.modeId } : {}), providerOptions: setup.providerOptions } as CreateRequest['config'];
    } catch (error) {
      throw new Error(`agent-teams did not start ${meta.label}: ${(error as Error).message}`);
    }
  }

  private freeLabel(teamId: string, title: string, provider: string): string {
    const taken = new Set([ORCHESTRATOR_LABEL, ...(this.deps.store.get(teamId)?.members.map(m => m.label) ?? []), ...(this.reserved.get(teamId) ?? [])]);
    const base = title.trim() ? slugify(title) : baseProvider(provider);
    let label = base;
    for (let n = 2; taken.has(label); n++) label = `${base}-${n}`;
    const set = this.reserved.get(teamId) ?? new Set<string>();
    set.add(label);
    this.reserved.set(teamId, set);
    return label;
  }

  /** Records the member on its team, then opens its pane (opencode members only) and records that too. */
  async onCreateAfter(agent: PluginHookAgent, paseo: PaseoApi, signal?: AbortSignal): Promise<void> {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || agent.background) return;
    const team = await this.ensureTeam(paseo, agent, meta);
    this.reserved.get(team.id)?.delete(meta.label);
    const worktree = await this.worktreeOf(paseo, agent, team);
    const member: RosterMember = {
      label: meta.label,
      serverId: team.serverId,
      agentId: agent.id,
      provider: baseProvider(agent.provider),
      ...(worktree ? { worktree } : {}),
      addedAt: this.now(),
    };
    this.record(team.id, member);

    if (!isOpencode(agent.provider) || !(await this.deps.settings()).openPanes) return;
    try {
      const paneId = await this.deps.windows.open(paseo, { agentId: agent.id, group: team.id, title: meta.label, cwd: agent.cwd }, signal);
      if (!paneId) return;
      this.record(team.id, { ...member, paneSessionId: paneId });
      await paseo.agents.ref(agent.id).setMetadata({ team: teamMetaValue({ ...meta, paneSessionId: paneId }) });
      this.log(`${meta.label}: pane ${paneId} in group ${team.id}`);
    } catch (error) {
      this.log(`${meta.label}: could not open a pane: ${(error as Error).message}`);
    }
  }

  /** The worktree the agent was created in, when it is a member's own (`launch_member`): its workspace says so in its metadata. */
  private async worktreeOf(paseo: PaseoApi, agent: PluginHookAgent, team: Team): Promise<WorktreeInfo | undefined> {
    if (!agent.workspaceId || agent.workspaceId === team.workspaceId) return undefined;
    try {
      const workspace = paseo.workspaces.ref(agent.workspaceId);
      await workspace.refresh();
      const info = readWorkspaceWorktree(workspace.metadata);
      return info ? { path: workspace.directory ?? agent.cwd, branch: info.branch, repo: info.repo, workspaceId: agent.workspaceId } : undefined;
    } catch (error) {
      this.log(`could not read the workspace of ${agent.id}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** The team the agent belongs to; created from its workspace when this is the first agent seen for it. */
  private async ensureTeam(paseo: PaseoApi, agent: PluginHookAgent, meta: TeamMeta): Promise<Team> {
    const id = this.deps.store.idOf(meta.project);
    const known = this.deps.store.get(id);
    if (known) return known;
    const workspace = agent.workspaceId ? paseo.workspaces.ref(agent.workspaceId) : undefined;
    await workspace?.refresh();
    const team: Team = {
      id,
      name: meta.project,
      workspaceId: agent.workspaceId ?? '',
      directory: workspace?.directory ?? agent.cwd,
      serverId: (await paseo.hosts.list()).self.serverId,
      createdAt: this.now(),
      members: [],
    };
    this.deps.store.save(team);
    return team;
  }

  /** Adds or replaces the roster entry (by agent, or by label for a team started again), and the charter member's state. */
  private record(teamId: string, member: RosterMember): void {
    this.deps.store.update(teamId, team => {
      const at = team.members.findIndex(m => m.agentId === member.agentId || m.label === member.label);
      const previous = at >= 0 ? team.members[at] : undefined;
      const entry = { ...previous, ...member, addedAt: previous?.agentId === member.agentId ? previous.addedAt : member.addedAt };
      if (!member.paneSessionId) delete entry.paneSessionId;
      if (at >= 0) team.members[at] = entry;
      else team.members.push(entry);
      delete team.endedAt;
      if (team.charter && member.label !== ORCHESTRATOR_LABEL) markCharterMember(team.charter, member.label, 'active', undefined, entry);
    });
  }

  /**
   * `agent.archive.after`: a member the user archived by hand is retired (marked on the charter, its worktree removed if that
   * loses nothing, the orchestrator told), then its pane closes. An agent the plugin retired is not on the roster any more.
   */
  async onArchived(agent: PluginHookAgent, paseo: PaseoApi): Promise<void> {
    try {
      await this.deps.retirer?.onArchived(paseo, agent);
    } finally {
      await this.onClosed(agent);
    }
  }

  /** Closes the member's pane. Runs for both close and archive; a repeat finds no pane id and does nothing. */
  async onClosed(agent: PluginHookAgent): Promise<void> {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || this.closing.has(agent.id)) return;
    this.closing.add(agent.id);
    try {
      await this.closePane(agent, meta);
    } finally {
      this.closing.delete(agent.id);
    }
  }

  private async closePane(agent: PluginHookAgent, meta: TeamMeta): Promise<void> {
    const teamId = this.deps.store.idOf(meta.project);
    const member = this.deps.store.get(teamId)?.members.find(m => m.agentId === agent.id);
    const paneId = member?.paneSessionId ?? meta.paneSessionId;
    try {
      await this.deps.windows.close(agent.id, paneId);
    } catch (error) {
      this.log(`${meta.label}: could not close pane ${paneId}: ${(error as Error).message}`);
      return;
    }
    if (paneId) {
      this.log(`${meta.label}: closed pane ${paneId}`);
      this.deps.store.update(teamId, team => {
        const entry = team.members.find(m => m.agentId === agent.id);
        if (entry) delete entry.paneSessionId;
        const planned = team.charter?.members.find(m => m.agentId === agent.id);
        if (planned) delete planned.paneSessionId;
      });
    }
  }

  /** Adds the team's text (and, for the orchestrator, its tools) to a team member's session. */
  async onOpenBefore(request: PluginSessionOpenRequest): Promise<PluginSessionOpenRequest> {
    const meta = readTeamMeta(request.metadata);
    if (!meta || request.background) return request;
    const id = this.deps.store.idOf(meta.project);
    const prompt = buildTeamPrompt({
      meta,
      team: this.deps.store.get(id),
      teamFile: this.deps.store.teamFilePath(id),
      templatesDir: await this.deps.templatesDir(),
    });
    const tools = [
      ...(this.deps.memberTools?.() ?? []),
      ...(meta.label === ORCHESTRATOR_LABEL ? this.deps.orchestratorTools({ templatesDir: this.deps.templatesDir }) : []),
    ];
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
      tools: [...request.tools.filter(t => !tools.some(own => own.name === t.name)), ...tools],
    };
  }
}
