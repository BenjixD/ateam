// What the plugin does on Paseo's hooks, with Paseo, the store and the iTerm CLI passed in so tests can fake them.
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent, PluginHookRequests, PluginHookResult, PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import type { AgentToolDefinition } from '@getpaseo/plugin/server';
import type { JsonValue } from '@getpaseo/protocol/agent-types';
import { slugify, ORCHESTRATOR_LABEL } from '../shared';
import { charterMemberOf, orchestratorOf, resolveRoleKind, type RosterMember, type Team, type WorktreeInfo } from '../model';
import { readWorkspaceWorktree } from '../worktrees';
import { Identity } from './identity';
import { recordMember } from './roster';
import { readTeamMeta, readWorkspaceTeam, teamMetaValue, type TeamMeta } from './meta';
import type { AllowedModels } from '../models';
import { buildTeamPrompt, PR_REVIEW_TOOL, PR_VERDICT_TOOL, TELL_USER_TOOL } from './prompt';
import { reviewReposOf } from './prReview';
import type { TeamStore } from './store';
import type { PolicyProvider } from './policy';
import { baseProvider, ensureTeamProviders, exactProvider, toTeamProvider } from './providers';
import { approvalSetup, needsStrictSetup, teamToolPolicy } from './setup';
import type { Retirer } from './retire';
import { readToolsRecord, writeToolsRecord } from '../autostart/watchdog';
import type { WindowManager } from './windows';

interface TeamPluginDeps {
  store: TeamStore;
  windows: WindowManager;
  /** The tools an orchestrator gets on top of the member tools (charter approval, launching members). */
  orchestratorTools: (context: { templatesDir: () => Promise<string> }) => AgentToolDefinition[];
  memberTools?: () => AgentToolDefinition[];
  templatesDir: () => Promise<string>;
  /** The user's allowed-models list, shown to an orchestrator. A list that cannot be read is left out of the prompt (the tools report it). */
  allowedModels?: () => AllowedModels;
  /** Who an agent is on a team (identity.ts). Default: one over `store`. */
  identity?: Identity;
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
  private readonly identity: Identity;

  constructor(private readonly deps: TeamPluginDeps) {
    this.log = deps.log ?? (() => {});
    this.identity = deps.identity ?? new Identity({ store: deps.store, log: this.log });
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
    const claimed = readTeamMeta(metadata);
    if (claimed?.label === ORCHESTRATOR_LABEL && this.deps.store.get(this.deps.store.idOf(claimed.teamId))?.orchestrator) {
      throw new Error(`The orchestrator of team ${claimed.teamId} is the user's own session; it cannot be created again. Start members with launch_member.`);
    }
    if (!claimed) {
      const teamId = await this.workspaceTeam(request, paseo);
      if (!teamId) return undefined;
      const label = this.freeLabel(this.deps.store.idOf(teamId), request.config.title ?? '', request.config.provider);
      this.log(`agent created in the workspace of team ${teamId}: joins as ${label}`);
      metadata = { ...metadata, team: teamMetaValue({ teamId, label }) };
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
   * The config on the member's team provider, with the provider settings the permission policy needs (setup.ts). Fails the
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
    const charter = this.deps.store.get(this.deps.store.idOf(meta.teamId))?.charter;
    try {
      const strict = needsStrictSetup(meta.label === ORCHESTRATOR_LABEL, charter?.approval);
      const setup = approvalSetup(baseProvider(provider) as PolicyProvider, config, strict);
      const toolPolicy = teamToolPolicy(baseProvider(provider) as PolicyProvider, strict, config.toolPolicy);
      return { ...config, provider, ...(setup.modeId ? { modeId: setup.modeId } : {}), providerOptions: setup.providerOptions, ...(toolPolicy ? { toolPolicy } : {}) } as CreateRequest['config'];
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

  /** Records the member on its team. No pane opens for it: the user opens one by clicking the member in the sidebar (the orchestrator `team start --spawn` made gets none either: it is opened only when the user runs `team pane <team> orchestrator`). */
  async onCreateAfter(agent: PluginHookAgent, paseo: PaseoApi, signal?: AbortSignal): Promise<void> {
    const meta = readTeamMeta(agent.metadata);
    if (!meta || agent.background) return;
    const team = await this.ensureTeam(paseo, { workspaceId: agent.workspaceId, cwd: agent.cwd }, meta);
    this.reserved.get(team.id)?.delete(meta.label);
    const orchestrator = orchestratorOf(team);
    if (meta.label === ORCHESTRATOR_LABEL && team.orchestrator && orchestrator?.agentId !== agent.id) {
      this.log(`agent ${agent.id} claims to be the orchestrator of ${team.name}, which is ${team.orchestrator.agentId}: not recorded`);
      return;
    }
    const worktree = await this.worktreeOf(paseo, agent, team);
    const member: RosterMember = {
      label: meta.label,
      serverId: team.serverId,
      agentId: agent.id,
      provider: baseProvider(agent.provider),
      ...(exactProvider(agent.provider) ? { launchedAs: agent.provider.trim() } : {}),
      ...(worktree ? { worktree } : {}),
      addedAt: this.now(),
    };
    this.record(team.id, member);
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
  private async ensureTeam(paseo: PaseoApi, where: { workspaceId: string | null; cwd: string }, meta: TeamMeta): Promise<Team> {
    const id = this.deps.store.idOf(meta.teamId);
    const known = this.deps.store.get(id);
    if (known) return known;
    const workspace = where.workspaceId ? paseo.workspaces.ref(where.workspaceId) : undefined;
    await workspace?.refresh();
    const team: Team = {
      id,
      name: meta.teamId,
      workspaceId: where.workspaceId ?? '',
      directory: workspace?.directory ?? where.cwd,
      serverId: await this.identity.serverId(paseo),
      createdAt: this.now(),
      members: [],
    };
    // A team another hook made meanwhile is kept, not replaced.
    return this.deps.store.upsert(id, current => current ?? team);
  }

  private record(teamId: string, member: RosterMember): void {
    recordMember(this.deps.store, teamId, member);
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
    const teamId = this.deps.store.idOf(meta.teamId);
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

  /**
   * Adds the team's text and tools to a team member's session. The orchestrator's tools and text go only to the agent the team
   * recorded as its orchestrator: `request.agentId` is checked, and the agent's own metadata and labels are never enough (so an
   * imported session has none until its identity is written). The one exception is the first open of an orchestrator this daemon
   * is creating (`team start --spawn`) for a team that has none yet, which claims the team.
   */
  async onOpenBefore(request: PluginSessionOpenRequest, paseo: PaseoApi): Promise<PluginSessionOpenRequest> {
    if (request.background) return request;
    const agent = { id: request.agentId, metadata: request.metadata as Record<string, JsonValue> };
    const hint = readTeamMeta(request.metadata);
    let principal = await this.identity.resolve(paseo, agent);
    if (!principal && hint?.label === ORCHESTRATOR_LABEL && request.reason === 'create') principal = await this.claim(paseo, request, hint);

    let meta: TeamMeta;
    let team: Team | undefined;
    if (principal) {
      team = principal.team;
      meta = { ...(hint ?? { teamId: team.id, label: principal.label }), teamId: team.id, label: principal.label };
    } else if (hint && hint.label !== ORCHESTRATOR_LABEL) {
      team = this.deps.store.get(this.deps.store.idOf(hint.teamId));
      if (team?.members.some(m => m.label === hint.label && m.agentId !== request.agentId)) return request;
      meta = hint;
    } else {
      return request;
    }
    const isOrchestrator = principal?.kind === 'orchestrator';
    const prompt = buildTeamPrompt({
      meta: { ...meta, teamId: team?.name ?? meta.teamId },
      team,
      teamFile: this.deps.store.teamFilePath(team?.id ?? this.deps.store.idOf(meta.teamId)),
      adopted: isOrchestrator && Boolean(team?.orchestrator),
      postsReviews: !isOrchestrator && this.postsReviews({ team, label: meta.label }),
      templatesDir: await this.deps.templatesDir(),
      ...(isOrchestrator ? { allowedModels: this.listedModels() } : {}),
    });
    const tools = this.toolsFor(isOrchestrator, isOrchestrator ? undefined : { team, label: meta.label });
    // The autostart watchdog reads this to know an always-on orchestrator has its team tools after a reopen.
    if (isOrchestrator && team) writeToolsRecord(this.deps.store.folder(team.id), request.agentId, tools.map(t => t.name));
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
      tools: [...request.tools.filter(t => !tools.some(own => own.name === t.name)), ...tools],
    };
  }

  private listedModels(): AllowedModels | undefined {
    try {
      return this.deps.allowedModels?.();
    } catch (error) {
      this.deps.log?.(`allowed-models list not shown: ${(error as Error).message}`);
      return undefined;
    }
  }

  /**
   * Every tool is in the member's context on every turn (a few hundred tokens each), so a member of a charter does not get what it never calls:
   * `pr_review` and `pr_verdict` are the reviewer's of an always-on team whose PR gate watches a repository (a team's own reviewers report in the team's reports), and
   * `tell_user` an always-on team's. A member the charter does not name keeps `tell_user`.
   */
  /** Whether the member has `pr_review` and `pr_verdict`: the reviewer of an always-on team whose PR gate watches a repository. Nobody else is offered it. */
  private postsReviews(member?: { team?: Team; label: string }): boolean {
    return Boolean(member?.team && reviewReposOf(member.team, member.label, id => this.deps.store.folder(id)).length);
  }

  private toolsFor(orchestrator: boolean, member?: { team?: Team; label: string }) {
    const planned = member?.team ? charterMemberOf(member.team.charter, member.label) : undefined;
    const alwaysOn = member?.team ? Boolean(member.team.alwaysOn) : true;
    const postsReviews = this.postsReviews(member);
    return [
      ...(this.deps.memberTools?.() ?? []).filter(tool => tool.name === PR_REVIEW_TOOL || tool.name === PR_VERDICT_TOOL ? postsReviews : !planned || tool.name !== TELL_USER_TOOL || alwaysOn),
      ...(orchestrator ? this.deps.orchestratorTools({ templatesDir: this.deps.templatesDir }) : []),
    ];
  }

  /**
   * Makes sure the orchestrator of `team` has a tools record, for a session that opened before the record existed (or whose record was
   * lost): written on plugin load and on any team hook, but only when it is missing or names other tools or another agent. An equal
   * record is left as it is, so its `at` stays the time of the last open, which is what the watchdog checks after a reopen.
   */
  refreshToolsRecord(team: Team | undefined, agentId?: string): void {
    const orchestrator = team ? orchestratorOf(team)?.agentId : undefined;
    if (!team || !orchestrator || team.endedAt || (agentId !== undefined && agentId !== orchestrator)) return;
    const folder = this.deps.store.folder(team.id);
    const names = this.toolsFor(true).map(t => t.name);
    const record = readToolsRecord(folder);
    if (record && record.agentId === orchestrator && names.length === record.tools.length && names.every(name => record.tools.includes(name))) return;
    writeToolsRecord(folder, orchestrator, names, this.deps.now?.());
  }

  /** On plugin load: every live team's orchestrator gets its record, whenever its session opened. */
  refreshAllToolsRecords(): void {
    try {
      for (const team of this.deps.store.list()) this.refreshToolsRecord(team);
    } catch (error) {
      this.log(`tools record refresh failed: ${(error as Error).message}`);
    }
  }

  /** On any hook of a team's agent: the record of the team's orchestrator, when that is the agent. */
  onTeamHook(agent: { id: string; metadata?: unknown }): void {
    try {
      const meta = readTeamMeta(agent.metadata as Record<string, JsonValue> | undefined);
      if (meta) this.refreshToolsRecord(this.deps.store.get(this.deps.store.idOf(meta.teamId)), agent.id);
    } catch (error) {
      this.log(`tools record refresh failed: ${(error as Error).message}`);
    }
  }

  /** The first open of a spawned orchestrator: the team has no orchestrator yet, so this agent is recorded as it. */
  private async claim(paseo: PaseoApi, request: PluginSessionOpenRequest, meta: TeamMeta) {
    const known = this.deps.store.get(this.deps.store.idOf(meta.teamId));
    if (known?.orchestrator) return undefined;
    const team = known ?? await this.ensureTeam(paseo, { workspaceId: request.workspaceId, cwd: request.cwd }, meta);
    this.record(team.id, { label: ORCHESTRATOR_LABEL, serverId: await this.identity.serverId(paseo), agentId: request.agentId, provider: baseProvider(request.provider), addedAt: this.now() });
    this.log(`${request.agentId} is the orchestrator of ${team.name} (spawned)`);
    return this.identity.resolve(paseo, { id: request.agentId, metadata: request.metadata as Record<string, JsonValue> });
  }
}
