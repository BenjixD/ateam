// snapshot.json: what the plugin writes beside STATE.md, for a reader that is not an agent (the orchestrator's sidebar). It is derived
// from the team's own records every time STATE.md is regenerated; nothing reads it back. Schema 1, documented in docs/snapshot.md. This
// file has no imports, so a package that runs elsewhere (the TUI) can take the types and `readSnapshotFile` as they are.
//
// Conventions: a field that is unknown or has nothing to say is left out, never null. Times are ISO 8601 UTC. A reader that finds a
// `schema` it does not know must show "unsupported team data" and read nothing else.

export const SNAPSHOT_FILE = 'snapshot.json';
export const SNAPSHOT_SCHEMA = 1 as const;

export type SnapshotMemberState = 'active' | 'retired' | 'planned';
export type SnapshotAgentStatus = 'running' | 'idle' | 'closed' | 'error' | 'initializing' | 'archived' | 'unknown';
export type SnapshotPrSource = 'recorded' | 'artifact' | 'message';
export type SnapshotQuestionStatus = 'open' | 'asked';
export type SnapshotCost = 'high' | 'med' | 'low';

export interface SnapshotMember {
  label: string;
  role?: string;
  /** `active`: on the roster; `retired` and `planned`: on the charter only. */
  state: SnapshotMemberState;
  /** The agent's status in Paseo; only for an active member. */
  agent?: SnapshotAgentStatus;
  /** The task it is on: the one it is working, else the oldest waiting; or its last finished one. */
  task?: { id: string; state: string; title?: string };
  openTasks: number;
  /** The last time the member did anything (a turn, a task update). */
  lastActiveAt?: string;
  /** The iTerm pane showing it (opencode members on this machine). */
  paneSessionId?: string;
  worktree?: string;
  branch?: string;
  /** The PR the orchestrator recorded for it, else the newest in its tasks. */
  pr?: string;
}

/** A PR that one of the team's own records holds; never one found by looking at the repository. */
export interface SnapshotPr {
  url: string;
  /** `owner/name` on the host of the URL. */
  repo: string;
  number: number;
  /** The member it belongs to: the one the orchestrator recorded it for, else the one whose task artifact carries it, else the one whose task text names it first. */
  member: string;
  source: SnapshotPrSource;
  taskId?: string;
}

export type SnapshotDecision = { id: string; text: string; at: string };
export type SnapshotFollowUp = { id: string; text: string; for?: string; at: string };

/** Only what waits on the user's answer or action: nothing here is the team's own business. */
export type SnapshotGoalStatus = 'active' | 'done';
export type SnapshotCriterionKind = 'signal' | 'grader' | 'human';
export type SnapshotCriterionBy = 'user' | 'approved' | 'draft';

/** A criterion of a goal's spec, as the spec text says it. There is no verdict: grades are not recorded anywhere the plugin keeps. */
export interface SnapshotCriterion {
  /** `C1`, `C2`, ... */
  id: string;
  /** How it is checked, when the spec says: a test or measurement (`signal`), a reviewer reading (`grader`), the user looking (`human`). */
  kind?: SnapshotCriterionKind;
  /** Whose it is: the user's own words (`user`), approved by a yes (`approved`), or a draft note (`draft`). */
  by: SnapshotCriterionBy;
  /** The criterion's whole sentence, as the spec says it: a row shortens it, the goal's dialog shows it whole. */
  text: string;
  /** The test to run or what to look at (the spec's `how:`). */
  how?: string;
  /** The user's own words that make it a `user` criterion. */
  quote?: string;
  /** The spec's own mark on it (`met`, `unmet`, `partial`) when its text ends with one ("...; met."); absent otherwise. Not a grade the plugin records. */
  status?: 'met' | 'unmet' | 'partial';
}

/** What the goal's spec says, section by section, as the spec writes it. Every part is optional: a spec may leave one out. */
export interface SnapshotGoalSpec {
  /** The user's words, whole (every message of it), quotes and all: no cap, the spec itself is at most 4,000 characters. */
  directive?: string;
  /** The reasoning chain as written (`a -> b -> c`). */
  why?: string;
  outcome?: string;
  signal?: string;
  /** What the goal does not cover, as written. */
  not?: string;
  assumed?: string;
  horizon?: string;
  review?: string;
  /** The other ways that would also reach the outcome, as written. */
  alternatives?: string;
}

/** One question of the goal's queue, whatever its status. */
export interface SnapshotGoalQuestion {
  /** `Q1`, ... within the goal. */
  id: string;
  key: string;
  text: string;
  proposed: string;
  status: 'open' | 'asked' | 'answered' | 'assumed' | 'dropped';
  /** The answer, when `answered` and not forgotten. */
  answer?: string;
}

/** One revision of a goal's ascertained directive and what moved it. */
export interface SnapshotAscertainedRevision {
  version: number;
  at: string;
  /** `climb` (the first draft), `answer`, `research`, `finding`, `criterion` or `user`. */
  kind: string;
  /** The question (`Q2`), criterion (`C3`), member, task or report it came from. */
  ref?: string;
  /** `user`: their own words. */
  quote?: string;
  note: string;
}

/** A proposed revision of the ascertained directive, waiting for the user. */
export interface SnapshotGoalAscertainedPending {
  text: string;
  implied?: string[];
  /** `climb`, `answer`, `research`, `finding`, `criterion` or `user`. */
  kind: string;
  ref?: string;
  quote?: string;
  /** When it was proposed (ISO UTC). */
  at: string;
}

/** What the team has learned the user means, beside the directive (`spec.directive`, which a revision never changes). */
export interface SnapshotGoalAscertained {
  version: number;
  text: string;
  /** The concepts the user's words imply. */
  implied?: string[];
  /** Every version kept (the last 20), oldest first. */
  revisions: SnapshotAscertainedRevision[];
}

export interface SnapshotGoal {
  id: string;
  /** The goal's whole text. */
  text: string;
  /** A short title made from the text (at most 80 characters). */
  title: string;
  /** `active` (the default) or `done`: a done goal stays on record. */
  status: SnapshotGoalStatus;
  /** When it was marked done (ISO). */
  doneAt?: string;
  /** The version of the goal's current spec; absent when it has none. */
  specVersion?: number;
  /** `proposed` or `approved`, as the spec's header says; absent when it has no spec or the header says neither. */
  specState?: 'proposed' | 'approved';
  /** The spec's criteria in order; empty when it has no spec. */
  criteria: SnapshotCriterion[];
  /** The spec's sections, for the goal's dialog; absent when it has no spec. */
  spec?: SnapshotGoalSpec;
  /** A revision of the ascertained directive that waits for the user's yes (the team is not on approve-all); it is not in force. */
  ascertainedPending?: SnapshotGoalAscertainedPending;
  /** The ascertained directive; absent until the goal has one (a spec written before it, or by hand, has none). */
  ascertained?: SnapshotGoalAscertained;
  /** The goal's whole question queue, in order; empty when it has none. */
  questions: SnapshotGoalQuestion[];
}

export interface SnapshotNeedsYou {
  /** Permission requests a member waits on, that the orchestrator has not yet been told about (the notice is kept until it reads it). */
  permissions: Array<{ member?: string; text: string }>;
  /** Open decisions the orchestrator marked as waiting on the user (`needsUser`). */
  decisions: SnapshotDecision[];
  /** Questions of the goals' queues that wait for the user: queued (`open`) or asked and not yet answered. */
  questions: Array<{ goal: string; id: string; text: string; proposed: string; cost: SnapshotCost; needAt?: string; status: SnapshotQuestionStatus }>;
  /** Open follow-ups the orchestrator marked `for: "user"`. */
  followUps: SnapshotFollowUp[];
}

/** The team's own open records (standing rules, choices made, follow-ups for members): not waiting on the user, shown apart and collapsed. */
export interface SnapshotTeamRecords {
  decisions: SnapshotDecision[];
  followUps: SnapshotFollowUp[];
}

/** What a label has used, from the metrics. Only what was measured: `usd` is absent when no turn of it had a priced reading. */
export interface SnapshotUsage {
  label: string;
  turns: number;
  activeMs: number;
  toolCalls: number;
  tokens?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  usd?: number;
  /** Some of its turns could not be measured: the figures are a lower bound. */
  partial?: true;
}

export interface SnapshotBudget {
  usd: number;
  /** The goal that records it. */
  goal: string;
}

/** An always-on team's spend for the local day against its daily budget: the same numbers as `agent-teams aoo status` and the metrics ledger. */
export interface SnapshotToday {
  /** The local day, YYYY-MM-DD. */
  day: string;
  /** What the daily budget counts of that day, in dollars (`counts` says which turns). */
  usd: number;
  /** The team's daily budget, in dollars. */
  budgetUsd: number;
  counts: 'all' | 'autonomous';
  /** True when some turns of the day have no price, so `usd` is a lower bound. */
  lowerBound?: boolean;
}

export interface SnapshotFile {
  schema: typeof SNAPSHOT_SCHEMA;
  generatedAt: string;
  team: { id: string; name: string; orchestratorSessionId?: string };
  members: SnapshotMember[];
  trackedPRs: SnapshotPr[];
  needsYou: SnapshotNeedsYou;
  teamRecords: SnapshotTeamRecords;
  goals: SnapshotGoal[];
  mergeOrder: string[];
  cost: {
    members: SnapshotUsage[];
    orchestrator?: SnapshotUsage;
    /** The measured dollars of every label above, summed; absent when none was measured. */
    totalUsd?: number;
    /** The cap a goal records, when one does. */
    budget?: SnapshotBudget;
    /** Only an always-on team: today's counted spend against its daily budget. */
    today?: SnapshotToday;
  };
}

export type SnapshotRead = { ok: true; snapshot: SnapshotFile } | { ok: false; reason: 'unreadable' | 'unsupported'; schema?: unknown };

/** Reads the text of a snapshot.json. A schema other than the one this file describes is `unsupported`: show that, not a guess. */
export function readSnapshotFile(text: string): SnapshotRead {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, reason: 'unreadable' }; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'unreadable' };
  const schema = (parsed as { schema?: unknown }).schema;
  if (schema !== SNAPSHOT_SCHEMA) return { ok: false, reason: 'unsupported', schema };
  return { ok: true, snapshot: parsed as SnapshotFile };
}
