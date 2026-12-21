export interface WorktreeRow {
  path: string;
  head: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
}
export interface Owner { team: string; label: string; state: string }
export interface AuditRow {
  path: string;
  branch: string;
  main: boolean;
  prunable?: boolean;
  owner?: Owner;
  sizeKb: number;
  idleDays?: number;
  merged: boolean;
  wip: number;
  scratch: number;
  unpushed: number;
  pr?: { number: number; state: string; url: string };
  bucket: 'main' | 'prune' | 'in-use' | 'hold-wip' | 'hold-unpushed' | 'recent' | 'safe' | 'safe-after-scratch' | 'check-closed-pr' | 'keep-unmerged' | 'orphan';
}
export interface AuditResult { repo: string; base?: string; rows: AuditRow[]; branches: number; mergedBranches: number }
export type Runner = (cmd: string, args: string[], cwd?: string) => string | undefined;
export function runCommand(cmd: string, args: string[], cwd?: string): string | undefined;
export function parseWorktrees(porcelain: string): WorktreeRow[];
export function owners(teamsDir: string): Map<string, Owner>;
export function bucketOf(row: Partial<AuditRow> & { owner?: Owner }): AuditRow['bucket'];
export function suggestion(row: AuditRow, repo: string): string | undefined;
export function audit(options: { repo: string; base?: string; teamsDir?: string; gh?: boolean; run?: Runner; now?: number }): AuditResult;
export function format(result: AuditResult): string;
export function parseArgs(argv: string[]): { repo: string; base?: string; teamsDir?: string; gh: boolean; json: boolean; help?: boolean };
