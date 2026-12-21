export type Exec = (command: string, args: string[], cwd?: string) => string;
export type Bucket = 'hold-wip' | 'hold-open-pr' | 'hold-owned' | 'verify-recent-session' | 'hold-locked' | 'prunable' | 'safe' | 'review';
export interface PullState { number: number; state: 'open' | 'draft' | 'merged' | 'closed' | string }
export interface Owner { team: string; label: string; ended: boolean }
export interface WorktreeEntry { path: string; head: string; branch: string | null; detached: boolean; prunable: boolean; locked: boolean; bare: boolean; quoted: boolean }
export interface WorktreeRow {
  path: string; branch: string | null; sizeKb: number; ageDays?: number; merged: boolean; dirty: string; remote: string; locked: boolean; prunable: boolean;
  pr: string; owner: string; lastUsed: string; bucket: Bucket;
}
export interface BranchRow { name: string; state: string; pr: string; remote: string; bucket: Bucket }
export interface AuditResult { base: string; main?: string; rows: WorktreeRow[]; branches: BranchRow[]; orphans: Array<{ path: string; sizeKb: number }> }
export const RECENT_DAYS: number;
export const run: Exec;
export const READ_ONLY_GIT: string[];
export function readOnly(exec: Exec): Exec;
export function shellQuote(text: string): string;
export function parseWorktrees(porcelain: string): WorktreeEntry[];
export function loadOwners(teamsDir: string, read?: unknown, list?: unknown): Map<string, Owner>;
export function loadSessions(db: string, exec?: Exec): (worktree: string) => number | undefined;
export function loadPulls(repo: string, exec?: Exec): Map<string, PullState>;
export function bucketOf(input: { dirty: string; pr?: PullState; merged: boolean; remote: string; owner?: Owner; recent: boolean; locked?: boolean; prunable?: boolean }): Bucket;
export function human(sizeKb: number): string;
export function findBase(repo: string, given: string | undefined, exec?: Exec): string | undefined;
export function audit(options: {
  repo: string; base: string; now?: number; exec?: Exec; pulls?: Map<string, PullState>; owners?: Map<string, Owner>;
  lastUsed?: (worktree: string) => number | undefined; exists?: (path: string) => boolean; list?: (dir: string) => string[];
}): AuditResult;
export function format(result: AuditResult): string;
export function main(argv: string[], deps?: {
  exec?: Exec; write?: (text: string) => void; fail?: (text: string) => void; env?: Record<string, string | undefined>; home?: string;
  pulls?: Map<string, PullState>; owners?: Map<string, Owner>; lastUsed?: (worktree: string) => number | undefined;
}): number;
