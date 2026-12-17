/** A PR the team's own records hold: an entry of snapshot.json's trackedPRs. Nothing else is ever looked up. */
export interface TrackedPr {
  url: string;
  repo: string;
  number: number;
  member: string;
  source: 'recorded' | 'artifact' | 'message';
  taskId?: string;
}

export type ChecksState = 'passing' | 'failing' | 'pending' | 'none';
export type ReviewState = 'approved' | 'changes' | 'required' | 'none';
export type MergeableState = 'mergeable' | 'conflicting' | 'unknown';

export interface PrStatus {
  url: string;
  repo: string;
  number: number;
  member: string;
  title: string;
  /** `unknown`: GitHub did not answer for it (yet), or has no such PR. */
  state: 'open' | 'merged' | 'closed' | 'unknown';
  draft: boolean;
  checks: { state: ChecksState; passed: number; failed: number; pending: number; total: number };
  review: ReviewState;
  mergeable: MergeableState;
  /** Open, not a draft, checks green, approved, no conflicts. */
  ready: boolean;
}

export interface PrState {
  /** Statuses of the tracked PRs, in the order of the tracked list. */
  prs: PrStatus[];
  /** When each repo was last fetched without an error, epoch ms. */
  fetchedAt: Record<string, number>;
  /** The last error per repo; a repo that answered again is removed. Its older statuses stay in `prs`. */
  errors: Record<string, string>;
  refreshing: boolean;
}

/** Runs `gh` with these arguments and returns its stdout; rejects with a message on a non-zero exit. */
export type RunGh = (args: string[]) => Promise<string>;
