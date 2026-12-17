// The shapes of the team state the plugin keeps. Ported from iterm-mcp's projects/types.ts; the members are Paseo agents
// (`serverId` + `agentId`), the pane is only a view of one (design 6.6).
import type { Retire, RoleKind } from './roleKind';

/** How workers' permission prompts are handled; one mode per team (design 6.3). */
export type ApprovalMode = 'approve-all' | 'orchestrator-only' | 'everywhere';

/** Which Paseo provider runs a member (the glossary's provider). */
export type Provider = 'claude' | 'opencode' | 'codex';

/** Where a charter member is: not started, running, or finished and closed (can be resumed). */
export type CharterMemberState = 'planned' | 'active' | 'retired';

/** A launch that did not start: what the model and agent were, and what Paseo or the provider said. */
export interface StartFailure {
  model?: string;
  provider?: string;
  reason: string;
  at: string;
}

/** How to bring a retired member back: Paseo's unarchive of this agent, the same for every provider (design 6.4). */
export interface ResumeInfo {
  serverId: string;
  agentId: string;
  branch?: string;
  retiredAt: string;
  /** The last task message, one sentence. */
  summary?: string;
}

/** A member's own git worktree: a Paseo workspace of kind worktree on a branch of the repository (design 6.4). */
export interface WorktreeInfo {
  /** The worktree's directory, where the member works. */
  path: string;
  branch: string;
  /** The main checkout of the repository the worktree belongs to. */
  repo: string;
  /** The Paseo workspace of the worktree: archived with it. */
  workspaceId?: string;
}

/** One member of the approved team, from its template. */
export interface CharterMember {
  /** The member's label (`coder-1`), which it launches under; saved teams from before the rename call it `id`. */
  label: string;
  role: string;
  kind?: RoleKind;
  /** Absent: the default worker model. */
  model?: string;
  /** Absent: the orchestrator's provider. */
  provider?: Provider;
  worktree: boolean;
  /**
   * The git repository its worktree is made from (`~` allowed). Absent: the charter's `repo`, else the team's directory, which
   * for an adopted team is not a repository. Approved with the team: `launch_member` takes no repository of its own.
   */
  repo?: string;
  /** Ids this member reviews or challenges. */
  checks: string[];
  /** Ids it may message directly besides the orchestrator and its reviewer links (`linksOf`); the pair is symmetric. Absent: none. */
  talksTo?: string[];
  start: 'now' | 'on-demand';
  /** Closes when its task is done, or stays. Absent: its kind's default, else the team's (`resolveRetire`). */
  retire?: Retire;
  /** The template's text for this member: placed at the top of its brief. */
  context?: string;
  /** A connected Paseo host (its label or server id) to run the member on, instead of this machine (design 6.5). Absent: here. */
  host?: string;
  /** The directory on `host` it works in; the host's filesystem, not this one. */
  cwd?: string;
  state: CharterMemberState;
  /** The Paseo agent running the member, set at launch; always the pair. */
  serverId?: string;
  agentId?: string;
  /** The iTerm pane showing it; opencode members only. */
  paneSessionId?: string;
  /** Set when a launch of this planned member failed to start (its model or provider was refused): the plugin's own record, which lets amend_team change the model without the user. */
  startFailure?: StartFailure;
  /** Set once retired. */
  resume?: ResumeInfo;
  /** Its worktree, once launched in one (kept after it retired: the branch comes back on resume). The member's `worktree` is only the wish. */
  checkout?: WorktreeInfo;
}

export type DestinationService = 'slack' | 'jira' | 'confluence' | 'github';

/** Where the communicator may post, per service (`slack`: `channels`, `dm`, `threads-only`; `jira`: `site`, `project`, `epic`, `backlog`, `issue-types`, `may`; ...). A service with nothing is draft only. */
export type Destinations = Partial<Record<DestinationService, Record<string, string | string[] | boolean>>>;

/** The team the user approved: a copy of a template's settings and members, kept in the plugin's state and rendered into TEAM.md. */
export interface Charter {
  /** The template's name. */
  template: string;
  approval: ApprovalMode;
  retire: Retire;
  /** Posting outside the team (Slack, Atlassian, GitHub comments): the communicator asks the user (`ask`) or not (`auto`). */
  external: 'ask' | 'auto';
  /** MCP server names that count as outside the team. */
  externalTools: string[];
  /** Tool globs of those servers that may run without asking. */
  externalRead: string[];
  /** Where the communicator may post; absent or empty: it only drafts. */
  destinations?: Destinations;
  /** The repository that members' worktrees are made from, unless the member names its own (`repo` of a charter member). */
  repo?: string;
  /** The template's text before its first member, copied as the team rules. */
  rules?: string;
  /** What the orchestrator changed from the template, one line each. */
  changes?: string[];
  /** When the user approved it (ISO 8601). */
  approvedAt?: string;
  /** The id of the user's message that last approved the team or a change to it (`approve_team`, `amend_team`): one message approves once. */
  approvedBy?: string;
  members: CharterMember[];
}

/** A Paseo agent on the team, with or without a charter entry. The orchestrator is one too. */
export interface RosterMember {
  label: string;
  serverId: string;
  agentId: string;
  provider: string;
  role?: string;
  roleKind?: RoleKind;
  model?: string;
  /** The iTerm pane showing it; opencode members only. */
  paneSessionId?: string;
  /** Its own worktree, when it was launched with one. */
  worktree?: WorktreeInfo;
  /** The connected host it runs on, when that is not this machine: `serverId` is the host's, and the plugin has no pane for it. */
  host?: string;
  /** The directory it works in on that host. */
  cwd?: string;
  addedAt: string;
}

/**
 * The one orchestrator of a team: the user's own opencode session, adopted into Paseo. Nothing else is the orchestrator, whatever
 * label or metadata it carries: every tool, task, hook, permission and notice is authorised and routed by this identity. Written
 * when the session is adopted (or attached again); a team without it is an older one, whose orchestrator is its roster member
 * labelled `orchestrator` (see `orchestratorOf`).
 */
export interface OrchestratorIdentity {
  /** The provider (opencode) session id of the user's session. */
  sessionId: string;
  /** The Paseo agent the session was imported as. */
  agentId: string;
  /** The Paseo daemon that agent lives on. */
  serverId: string;
  /** When the session was adopted (ISO 8601). */
  adoptedAt: string;
  /**
   * Where the imported history ends: the highest `seqEnd` in the Paseo agent's timeline right after `paseo import` (0 for an
   * empty one). Sequence numbers are per agent and only grow, so an entry with `seqStart` above it was written after the adoption.
   * `adopt` reads it from the agent's timeline and keeps it as long as the agent is the same; `attach` fills it in for a record
   * that has none. The user's yes to a team only counts when it, and the proposal before it, are above it. Absent, approve_team
   * refuses: there is no clock fallback.
   */
  boundarySeq?: number;
  /**
   * The user message the adoption started from, recorded by `adopt` when it is first run: the one message from before the boundary
   * that an explicit request may be (`approve_team`, explicit.ts). Only an id: the text is read from the timeline when it is needed.
   */
  requestAnchor?: { messageId: string };
}

/** A goal or an outcome of the project, with a short id (`G1`, `O2`) that stays when its text changes. */
export interface ProjectItem {
  id: string;
  text: string;
}

/**
 * The project behind a team's work (docs/glossary.md): its context, its goals and the outcomes it expects. One per team, kept in
 * team.json and rendered into PROJECT.md beside TEAM.md. The user and the orchestrator change it (`project_update`), without a yes.
 */
export interface Project {
  /** The full context behind the work, and what was already done before the team. */
  context?: string;
  goals: ProjectItem[];
  outcomes: ProjectItem[];
  /** What changed and when, one line each. */
  changes?: string[];
  updatedAt?: string;
}

/** What the plugin keeps for one team. The id is the team's stable id (a UUID for an adopted team, else the slug of the project name), which also names the pane group; `name` is for display. */
export interface Team {
  id: string;
  name: string;
  description?: string;
  workspaceId: string;
  directory: string;
  serverId: string;
  /** The team's orchestrator. Absent on a team from before sessions were adopted: its orchestrator is the roster member labelled `orchestrator`. */
  orchestrator?: OrchestratorIdentity;
  /** The approved team, once the user approved a template. */
  charter?: Charter;
  /** The project the team works on, once the orchestrator recorded it. */
  project?: Project;
  /** The id of the user's message that last confirmed a brief the plugin found unrelated (`launch_member` with `unrelated: true`): one yes confirms once. */
  briefConfirmedBy?: string;
  createdAt: string;
  /** Set when the team was wound down (`end_team`). */
  endedAt?: string;
  members: RosterMember[];
}
