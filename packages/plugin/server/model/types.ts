// The shapes of the team state the plugin keeps. Ported from iterm-mcp's projects/types.ts; the members are Paseo agents
// (`serverId` + `agentId`), the pane is only a view of one.
import type { Retire, RoleKind } from './roleKind';
import type { ApprovalMode } from './approvalNames';

/** How workers' permission prompts are handled; one mode per team (approvalNames.ts). */
export type { ApprovalMode };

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

/** How to bring a retired member back: Paseo's unarchive of this agent, the same for every provider. */
export interface ResumeInfo {
  serverId: string;
  agentId: string;
  branch?: string;
  retiredAt: string;
  /** What its agent ran on (`RosterMember.launchedAs`). */
  launchedAs?: string;
  /** The last task message, one sentence. */
  summary?: string;
}

/** A member's own git worktree: a Paseo workspace of kind worktree on a branch of the repository. */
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
  /** A connected Paseo host (its label or server id) to run the member on, instead of this machine. Absent: here. */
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
  /**
   * Set while a replacement of an existing member is in flight or has failed: the provider string (`opencode/<model>`) its previous agent really ran on (absent when Paseo no longer says: the charter's).
   * It marks the member as one that already exists (never refused by the allowed-models list, which is for new members) and is what a retry starts on
   * until the user changes the model; cleared by a start that works and by an amend that changes its model or provider.
   */
  kept?: { provider?: string };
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
  /** What was done on the strength of `approvedBy`, as `op:id`: one yes covers each change once, however many calls carry them. */
  approvedOps?: string[];
  members: CharterMember[];
}

/** A Paseo agent on the team, with or without a charter entry. The orchestrator is one too. */
export interface ReadGrant {
  label: string;
  agentId: string;
  /** the MCP server's own name, lower case (`slack`, `atlassian`; grants.ts: `serviceOf`). */
  service: string;
  grantedAt: string;
  /** The id of the user's message that granted it. */
  anchor: string;
}

/** A folder the user let a member reach (`external_directory`): the folder and everything under it, for the agent the member has now. */
export interface FolderGrant {
  label: string;
  agentId: string;
  /** The real path of the folder the request named. */
  dir: string;
  grantedAt: string;
  /** The id of the user's message that granted it. */
  anchor: string;
  /** The orchestrator session (`OrchestratorIdentity.sessionId`) it was granted in: it ends with that session. Absent on a grant from before sessions were recorded: it stands as it did. */
  session?: string;
}

/**
 * A standing consent of the user's: every later action of this kind needs no question while the mode is not `manual`. Kinds: `merge`,
 * `github-write` (a comment, a review, an issue, another GitHub write) and `external:<service>` (a post to Slack, Atlassian). It is recorded
 * only from the user: their yes to the question about a request of that kind, or their own words (`amend_permissions`).
 */
export interface Consent {
  kind: string;
  grantedAt: string;
  /** The id of the user's message that gave it, or what the user answered in the host. */
  anchor: string;
  via: 'answer' | 'words';
}

/** A request the user let a member make (an allow of an action that is not a folder, a read or a post): the same tool with the same command, for the agent the member has now. It is never recorded for a post, which asks every time. */
export interface ActionGrant {
  label: string;
  agentId: string;
  /** The request's tool name (`bash`, `edit`, ...). */
  tool: string;
  /** What the request runs, as the policy reads it (`actionKey`). */
  key: string;
  grantedAt: string;
  /** The id of the user's message that granted it. */
  anchor: string;
}

/** One request (or one read group) a batch question lists: the exact requests that waited when it was asked. */
export interface PermissionBatchItem {
  label: string;
  agentId: string;
  requestIds: string[];
  service?: string;
  /** A read-only grant of `service`: allowed, it is saved for the member like a single read question's. */
  read?: boolean;
}

/** One permission question the plugin recorded for the user: which member's request it is for, and the message that used it up. */
export interface PermissionAsk {
  /** Unpredictable; the question put to the user holds it, and the user's yes must answer a question that does. */
  ref: string;
  label: string;
  agentId: string;
  requestId: string;
  service?: string;
  /** Set when the question is for a read-only grant of that service (every read of it that waits): the answer then applies to the whole group and the grant is saved. */
  read?: boolean;
  /** A batch question (`label` "all"): every request it lists, and only those. One yes, plain or an approve-all, allows them; a request that arrives later is not in it. */
  batch?: PermissionBatchItem[];
  /** A batch question's requests that the user's yes allowed and that were not delivered (the member's host failed): a call with the same ref delivers these, and only these, without a second yes. */
  undelivered?: Array<{ label: string; agentId: string; requestId: string }>;
  /** Answers a call has taken off `undelivered` and is sending now: no other call sends them, and the question is kept until the call finishes. */
  sending?: Array<{ label: string; agentId: string; requestId: string; /** When the call took it (ISO 8601): a send may still be on its way for a short while after, whatever became of the call. */ at?: string }>;
  /** The exact question put to the user (member, service, request id, scope, ref): the yes counts only as the first real reply after a message that holds it in full. */
  question?: string;
  askedAt: string;
  /** The id of the user's message whose yes was used up on this question. */
  spentBy?: string;
}

export interface RosterMember {
  label: string;
  serverId: string;
  agentId: string;
  provider: string;
  role?: string;
  roleKind?: RoleKind;
  model?: string;
  /** The provider string (`opencode/<model>`) its agent was started on: what a replacement of it starts on, whatever the charter says now. */
  launchedAs?: string;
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
export type GoalStatus = 'active' | 'done';

export interface ProjectItem {
  id: string;
  text: string;
  /** Goals only. Absent means `active`; `done` goals stay in the record, PROJECT.md and the snapshot, listed apart. */
  status?: 'done';
  /** When the goal was marked done (ISO). */
  doneAt?: string;
}

/**
 * The project behind a team's work (docs/glossary.md): its context, its goals and the outcomes it expects. One per team, kept in
 * team.json and rendered into PROJECT.md beside TEAM.md. The user and the orchestrator change it (`project_update`), without a yes.
 */
export interface Project extends ProjectGoalState {
  /** The full context behind the work, and what was already done before the team. */
  context?: string;
  goals: ProjectItem[];
  outcomes: ProjectItem[];
  /** What changed and when, one line each. */
  changes?: string[];
  updatedAt?: string;
}

/** The few questions that are tacit or costly to get wrong, as a fixed vocabulary; anything else is `other`, identified by its text. */
export const QUESTION_KEYS = ['loss-acceptable', 'who-are-users', 'goal-priority', 'merge-without-me', 'irreversible-fork', 'scale', 'other'] as const;
export type QuestionKey = (typeof QUESTION_KEYS)[number];
export type QuestionCost = 'high' | 'med' | 'low';
export type QuestionStatus = 'open' | 'asked' | 'answered' | 'assumed' | 'dropped';

/** One record of a goal's question queue (goals/G<n>.md). `qid` says which question it is: the key, or `other:<its text, normalised>`. */
export interface GoalQuestion {
  /** `Q1`, `Q2`, ... within the goal; stays when others close. */
  id: string;
  key: QuestionKey;
  qid: string;
  text: string;
  proposed: string;
  cost: QuestionCost;
  /** The task or step that depends on the answer. */
  needAt?: string;
  status: QuestionStatus;
  createdAt: string;
  askedAt?: string;
  /** The read counter (the turn clock) when it was marked asked. */
  askedRead?: number;
  closedAt?: string;
  /** Closed by the plugin, not by the orchestrator: asked and not answered in two further reads. */
  auto?: boolean;
  answer?: string;
  quote?: string;
  /** Its answer was forgotten: the question stays as a record, without the answer or the user's words. */
  forgotten?: boolean;
}

/** A goal's current spec (the `Spec G<n> vN` format of docs/goals.md) and the one-line log of its versions. */
export interface GoalSpec {
  text: string;
  /** The user's whole message as the spec's `Directive: "..."` holds it, given by the writer: the explicit boundary of the verbatim words. Absent in a spec written without it. */
  directive?: string;
  version: number;
  updatedAt: string;
  log: string[];
}

/** Where a revision of the ascertained directive came from. `climb` is the first draft; `user` carries the user's own words (it is also how they undo a revision). */
export const ASCERTAIN_KINDS = ['climb', 'answer', 'research', 'finding', 'criterion', 'user'] as const;
export type AscertainKind = (typeof ASCERTAIN_KINDS)[number];

/** One revision of the ascertained directive: what moved it, never what it said (the text is only the current one). */
export interface AscertainedRevision {
  version: number;
  at: string;
  kind: AscertainKind;
  /** The question (`Q2`) or criterion (`C3`) it came from, or the member, task or report a research or a finding came from. */
  ref?: string;
  /** `user`: their own words. */
  quote?: string;
  note: string;
}

/**
 * What the team has learned the user means, beside the directive (kept verbatim in the spec, which a revision never touches): the
 * current text, the concepts the words imply, and the versions with the source of each.
 */
export interface Ascertained {
  text: string;
  implied: string[];
  version: number;
  updatedAt: string;
  revisions: AscertainedRevision[];
}

/**
 * A revision of the ascertained directive that waits for the user's yes: the team's approval mode is not autopilot, so the user decides
 * (`project_update` `ascertainPending`). One per goal; a newer proposal replaces it. It is the revision as proposed, checked again when confirmed.
 */
export interface PendingAscertained {
  text: string;
  implied?: string[];
  kind: AscertainKind;
  ref?: string;
  quote?: string;
  note?: string;
  proposedAt: string;
  version: number;
  /** The question the plugin made for it, and its ref: the user's yes counts only as the reply to a message of the orchestrator's that is this question, word for word. */
  question: string;
  askRef: string;
}

/** What is kept per goal: the spec, the ascertained directive (and a revision of it that waits for the user) and the question queue. */
export interface GoalFile {
  spec?: GoalSpec;
  ascertained?: Ascertained;
  ascertainedPending?: PendingAscertained;
  questions: GoalQuestion[];
}

export type MemorySection = 'answers' | 'preferences' | 'lessons' | 'glossary';

/** One line of project/memory.md. The user's own words (`quote`) back every answer, preference and lesson. */
export interface MemoryEntry {
  /** `A1`, `P1`, `L1`, `W1`. */
  id: string;
  section: MemorySection;
  text: string;
  quote?: string;
  goal?: string;
  /** Answers: the question it answers (`key`, `qid`, and its text). */
  key?: string;
  qid?: string;
  question?: string;
  /** Answers: the questions whose answer this is, as `G1/Q2`; forgetting the entry forgets the answer on exactly these. */
  links?: string[];
  scope: 'goal' | 'project';
  at: string;
  /** The number of the latest goal when it was written or last carried: an answer unused for 5 goals leaves the always-read set. */
  usedGoal: number;
}

interface ProjectMemory {
  entries: MemoryEntry[];
}

/** What is kept per project beyond the one-liners; absent in a project that never used goal specs or memory. */
interface ProjectGoalState {
  goalFiles?: Record<string, GoalFile>;
  memory?: ProjectMemory;
  /** The turn clock: how many times the orchestrator read the project since the files began. */
  reads?: number;
  /** The reads at which questions were marked asked, one per call: the rolling cap counts them. */
  pauses?: number[];
}

/**
 * Set on a team that runs like a daemon (an always-on orchestrator, G7): it belongs to the machine, not to a terminal, comes back by
 * itself, and only watches and tells. Present: the team is always-on. The charter's `retire` is `keep` and `external` is `ask`
 * (`markAlwaysOn` sets both when the team has a charter).
 */
export interface AlwaysOn {
  /** The most it may spend in one day (USD). Default 5. */
  dailyBudget: number;
  /** What the daily budget counts: every turn, what the user typed included (`all`, the default), or only the turns nobody asked for (`autonomous`: schedule, event, restart). */
  budgetCounts?: 'autonomous' | 'all';
  /** Compact a member's (or the orchestrator's) session when it ends a turn with a context above `compactAt`, while the prompt cache is still warm. Default on; `false` opts out. */
  compact?: boolean;
  /** The context size (tokens of the last prompt) above which a session is compacted at idle. Default 60000. */
  compactAt?: number;
  /** When it was marked (ISO 8601). */
  since: string;
  /** Set while it is paused (`aoo pause`, or the budget guard): its watchdog does not bring it back and its schedules stay off. */
  pausedAt?: string;
  /** Who paused it: the user, or the budget guard. */
  pausedBy?: 'user' | 'budget';
  pauseReason?: string;
}

/** What the plugin keeps for one team. The id is the team's stable id (a UUID for an adopted team, else the slug of the team name), which also names the pane group; `name` is for display. */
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
  /** Present: an always-on orchestrator (see `AlwaysOn`). */
  alwaysOn?: AlwaysOn;
  /** The project the team works on, once the orchestrator recorded it. */
  project?: Project;
  /** The id of the user's message that last confirmed a brief the plugin found unrelated (`launch_member` with `unrelated: true`): one yes confirms once. */
  briefConfirmedBy?: string;
  /** The id of the user's message that last confirmed a revision of an ascertained directive (`project_update` `ascertainPending`): one yes confirms once. */
  ascertainConfirmedBy?: string;
  /** The id of the user's message that last let `team_permission` allow a member's waiting request: one yes allows once. */
  permissionConfirmedBy?: string;
  /**
   * What the user let a communicator read, from the orchestrator's conversation (`team_permission`): one entry per member and service.
   * Read-only: posting is never in it. Kept for the member's agent, so a restart and a resume keep it and a replacement starts without.
   */
  readGrants?: ReadGrant[];
  /** The folders the user let a member reach, from the same yes as an allow of a directory request: a grant covers the folder and everything under it for the member's agent, so the same folder, or one inside it, is not asked again. */
  folderGrants?: FolderGrant[];
  /** What the user consented to for the whole team, once (see `Consent`): merges, GitHub writes, posts to an outside service. */
  consents?: Consent[];
  /** The actions the user let a member run, from the same yes as an allow of a request: the same tool with the same command is not asked again, for the member's agent. */
  actionGrants?: ActionGrant[];
  /** What the orchestrator put to the user through `team_permission` (member, no answer): an allow is accepted only for one of these, by its `ref`, once. */
  permissionAsks?: PermissionAsk[];
  createdAt: string;
  /** Set when the team was wound down (`end_team`). */
  endedAt?: string;
  members: RosterMember[];
}
