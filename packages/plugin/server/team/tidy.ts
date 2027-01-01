// `ateam project tidy`: the orchestrator's regular cleanup of its project, so what finished goals leave behind does not grow the context it reads.
// The record's side (specs, outcomes, memory, change log) is model/tidy.ts; this is the files: the reports of finished goals move to reports/archive/,
// and the sizes before and after. The change is made under the team's lock (`TeamStore.update`), so the plugin in the daemon sees it.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeGoals, DEFAULT_KEEP_CHANGES, tidyProject, type Team, type TidyResult } from '../model';
import { appendHistory } from '../worktrees';
import { renderProject, writeProjectFiles } from './projectFiles';
import type { TeamStore } from './store';

/** When the cleanup is due: PROJECT.md or memory.md above these sizes (bytes), or this many reports (or bytes of them) outside reports/archive/. */
export const TIDY_THRESHOLDS = { projectBytes: 12_000, memoryBytes: 12_000, reportFiles: 200, reportBytes: 2_000_000 } as const;
/** A report changed within this many days stays, whatever it mentions: its task may still be open. */
export const DEFAULT_KEEP_DAYS = 1;
const ARCHIVE = 'archive';
/** A report is read for the goals it names up to this size; a bigger one is matched by its name only. */
const READ_LIMIT = 400_000;

export interface Sizes {
  projectBytes: number;
  memoryBytes: number;
  reportFiles: number;
  reportBytes: number;
  archived: number;
}

export interface TidyReport {
  team: string;
  dryRun: boolean;
  before: Sizes;
  after: Sizes;
  record: TidyResult;
  /** Reports moved (or, in a dry run, that would be) to reports/archive/. */
  archive: string[];
  kept: number;
  /** Why the cleanup is due (empty: it is not). Only a check or a dry run says; a run that changed things leaves it empty. */
  due: string[];
}

const sizeOf = (file: string): number => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

const treeSize = (path: string): { files: number; bytes: number } => {
  try {
    const stat = statSync(path);
    if (!stat.isDirectory()) return { files: 1, bytes: stat.size };
    return readdirSync(path).reduce((sum, name) => {
      const inner = treeSize(join(path, name));
      return { files: sum.files + inner.files, bytes: sum.bytes + inner.bytes };
    }, { files: 0, bytes: 0 });
  } catch {
    return { files: 0, bytes: 0 };
  }
};

const reportNames = (folder: string): string[] => {
  try {
    return readdirSync(join(folder, 'reports')).filter(name => name !== ARCHIVE && !name.startsWith('.'));
  } catch {
    return [];
  }
};

/** The sizes of what the orchestrator reads, in a team folder (PROJECT.md and project/memory.md; the reports outside the archive). */
export function measure(folder: string): Sizes {
  const reports = reportNames(folder).map(name => treeSize(join(folder, 'reports', name)));
  return {
    projectBytes: sizeOf(join(folder, 'PROJECT.md')),
    memoryBytes: sizeOf(join(folder, 'project', 'memory.md')),
    reportFiles: reports.reduce((sum, r) => sum + r.files, 0),
    reportBytes: reports.reduce((sum, r) => sum + r.bytes, 0),
    archived: treeSize(join(folder, 'reports', ARCHIVE)).files,
  };
}

/** Why the cleanup is due, one phrase each; empty when it is not: a size over its threshold, or something a finished goal left that the cleanup would take out. */
export function dueReasons(sizes: Sizes, plan: { archive: number; record: TidyResult }): string[] {
  const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
  const { record } = plan;
  return [
    sizes.projectBytes > TIDY_THRESHOLDS.projectBytes ? `PROJECT.md is ${kb(sizes.projectBytes)} (over ${kb(TIDY_THRESHOLDS.projectBytes)})` : '',
    sizes.memoryBytes > TIDY_THRESHOLDS.memoryBytes ? `project/memory.md is ${kb(sizes.memoryBytes)} (over ${kb(TIDY_THRESHOLDS.memoryBytes)})` : '',
    sizes.reportFiles > TIDY_THRESHOLDS.reportFiles || sizes.reportBytes > TIDY_THRESHOLDS.reportBytes
      ? `reports/ holds ${sizes.reportFiles} files, ${kb(sizes.reportBytes)} (over ${TIDY_THRESHOLDS.reportFiles} files or ${kb(TIDY_THRESHOLDS.reportBytes)})` : '',
    plan.archive ? `${plan.archive} report${plan.archive === 1 ? '' : 's'} of no active goal` : '',
    record.specs.length + record.outcomes.length + record.contextSections.length + record.memory.length
      ? `finished goals left ${[...record.specs.map(id => `the spec of ${id}`), ...record.outcomes.map(id => `outcome ${id}`), ...record.contextSections.map(h => `the context section "${h}"`), ...(record.memory.length ? [`${record.memory.length} memory entries`] : [])].join(', ')}` : '',
  ].filter(Boolean);
}

/** The reports (names in reports/) that stay: one named for an active goal, one that mentions an active goal, one changed in the last `keepDays` days. */
function plannedArchive(folder: string, active: Set<string>, keepDays: number, now: number): { move: string[]; kept: number } {
  const names = reportNames(folder);
  const move: string[] = [];
  for (const name of names) {
    const path = join(folder, 'reports', name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (now - stat.mtimeMs < keepDays * 86_400_000) continue;
    const lead = /^G\d+/.exec(name)?.[0];
    if (lead && active.has(lead)) continue;
    if (stat.isFile() && stat.size <= READ_LIMIT) {
      const refs = readFileSync(path, 'utf8').match(/\bG\d+\b/g) ?? [];
      if (refs.some(ref => active.has(ref))) continue;
    }
    move.push(name);
  }
  return { move, kept: names.length - move.length };
}

export interface TidyRun {
  /** Goal ids to treat as active besides the record's own. */
  keep?: string[];
  keepDays?: number;
  keepChanges?: number;
  /** Plan only: nothing is written or moved. */
  dryRun?: boolean;
  now?: Date;
}

/** The sizes PROJECT.md and project/memory.md would have for `team`, measured by rendering it into a temporary folder. */
function projected(team: Team): { projectBytes: number; memoryBytes: number } {
  const dir = mkdtempSync(join(tmpdir(), 'agent-teams-tidy-'));
  try {
    writeProjectFiles(dir, team);
    return { projectBytes: Buffer.byteLength(renderProject(team)), memoryBytes: sizeOf(join(dir, 'project', 'memory.md')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Tidies the team's project and folder: see the file's header. Undefined for an unknown team. */
export function tidyTeam(store: TeamStore, id: string, run: TidyRun = {}): TidyReport | undefined {
  const team = store.get(id);
  if (!team) return undefined;
  const folder = store.folder(id);
  const now = run.now ?? new Date();
  const at = now.toISOString();
  const before = measure(folder);
  const project = team.project ?? { goals: [], outcomes: [] };
  const active = activeGoals(project, run.keep);
  const { move, kept } = plannedArchive(folder, active, run.keepDays ?? DEFAULT_KEEP_DAYS, now.getTime());
  const options = { keep: run.keep, keepChanges: run.keepChanges ?? DEFAULT_KEEP_CHANGES, also: move.length ? `archived ${move.length} report${move.length === 1 ? '' : 's'} to reports/archive/` : undefined };
  const reportsAfter = reportNames(folder).filter(name => !move.includes(name)).map(name => treeSize(join(folder, 'reports', name)));
  const reportFiles = reportsAfter.reduce((sum, r) => sum + r.files, 0);
  const reportBytes = reportsAfter.reduce((sum, r) => sum + r.bytes, 0);
  const archivedAfter = before.archived + move.reduce((sum, name) => sum + treeSize(join(folder, 'reports', name)).files, 0);

  if (run.dryRun) {
    const copy = structuredClone(team);
    copy.project ??= { goals: [], outcomes: [] };
    const record = tidyProject(copy.project, at, options);
    return { team: id, dryRun: true, before, after: { ...projected(copy), reportFiles, reportBytes, archived: archivedAfter }, record, archive: move, kept, due: dueReasons(before, { archive: move.length, record }) };
  }

  let record: TidyResult | undefined;
  store.update(id, current => {
    current.project ??= { goals: [], outcomes: [] };
    record = tidyProject(current.project, at, options);
  });
  if (!record) return undefined;
  if (move.length) {
    const archive = join(folder, 'reports', ARCHIVE);
    mkdirSync(archive, { recursive: true });
    for (const name of move) {
      const target = join(archive, name);
      if (!existsSync(target)) renameSync(join(folder, 'reports', name), target);
    }
  }
  if (record.summary) appendHistory(folder, team.name, `project ${record.summary}`, now);
  return { team: id, dryRun: false, before, after: measure(folder), record, archive: move, kept, due: [] };
}

const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1_048_576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1_048_576).toFixed(1)} MB`);
const delta = (a: number, b: number) => `${bytes(a)} -> ${bytes(b)}`;

function recordLine(record: TidyResult): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const did = [
    record.specs.length ? `spec of ${record.specs.join(', ')}` : '',
    record.outcomes.length ? `outcome ${record.outcomes.join(', ')}` : '',
    record.contextSections.length ? `${plural(record.contextSections.length, 'context section')} (${record.contextSections.join('; ')})` : '',
    record.memory.length ? `${record.memory.length} memory entr${record.memory.length === 1 ? 'y' : 'ies'} of finished goals (${record.memory.join(', ')})` : '',
    record.changes ? `${plural(record.changes, 'old change line')}` : '',
  ].filter(Boolean);
  return `${did.length ? `dropped ${did.join('; ')}` : 'nothing to drop'}. Preferences, the glossary and project-wide answers stay.`;
}

export function describeTidy(report: TidyReport): string {
  const { before, after, record, archive } = report;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return [
    `${report.dryRun ? 'Would tidy' : 'Tidied'} team ${report.team}${report.dryRun ? ' (dry run: nothing changed)' : ''}.`,
    `Goals kept (active): ${record.active.join(', ') || 'none'}.`,
    `Reports: ${archive.length ? `${report.dryRun ? 'would archive' : 'archived'} ${plural(archive.length, 'report')} to reports/archive/` : 'none to archive'}; ${report.kept} stay.`,
    `Record: ${recordLine(record)}`,
    'Sizes (before -> after):',
    `  PROJECT.md        ${delta(before.projectBytes, after.projectBytes)}`,
    `  project/memory.md ${delta(before.memoryBytes, after.memoryBytes)}`,
    `  reports/          ${plural(before.reportFiles, 'file')}, ${bytes(before.reportBytes)} -> ${plural(after.reportFiles, 'file')}, ${bytes(after.reportBytes)} (archive: ${after.archived})`,
  ].join('\n') + '\n';
}

export function describeCheck(report: TidyReport): string {
  const sizes = report.before;
  const due = report.due;
  return [
    `PROJECT.md ${bytes(sizes.projectBytes)}, project/memory.md ${bytes(sizes.memoryBytes)}, reports/ ${sizes.reportFiles} files ${bytes(sizes.reportBytes)} (archive: ${sizes.archived}).`,
    due.length ? `Tidy is due: ${due.join('; ')}. Run \`ateam project tidy\`.` : 'Tidy is not due.',
  ].join('\n') + '\n';
}

export interface TidyCommand {
  team?: string;
  check?: boolean;
  dryRun?: boolean;
  /** `G7,G19`: goals to treat as active besides the record's own. */
  keep?: string;
  keepDays?: string;
  keepChanges?: string;
}

const count = (text: string | undefined, what: string): number | string | undefined => {
  if (text === undefined) return undefined;
  return /^\d+$/.test(text.trim()) ? Number(text) : `${what} takes a number (not "${text}")`;
};

/** `ateam project tidy`: the team of `--team`, else the one this session is the orchestrator of ($OPENCODE_SESSION_ID, $PASEO_AGENT_ID). */
export function runProjectTidy(args: TidyCommand, store: TeamStore, env: NodeJS.ProcessEnv = process.env): { code: number; out?: string; err?: string; json?: unknown } {
  const days = count(args.keepDays, '--keep-days');
  const changes = count(args.keepChanges, '--keep-changes');
  for (const value of [days, changes]) if (typeof value === 'string') return { code: 2, err: `${value}\n` };
  const keep = (args.keep ?? '').split(',').map(id => id.trim().toUpperCase()).filter(Boolean);
  const bad = keep.find(id => !/^G\d+$/.test(id));
  if (bad) return { code: 2, err: `--keep takes goal ids such as G7,G19 (not "${bad}")\n` };

  let id: string | undefined;
  if (args.team) {
    id = store.get(args.team)?.id ?? (args.team.length >= 6 ? store.list().filter(t => t.id.startsWith(args.team as string)).map(t => t.id)[0] : undefined);
    if (!id) return { code: 1, err: `no team ${args.team}\n` };
  } else {
    const session = env.OPENCODE_SESSION_ID?.trim();
    const agent = env.PASEO_AGENT_ID?.trim();
    const found = store.list().filter(t => !t.endedAt && ((session && t.orchestrator?.sessionId === session) || (agent && t.orchestrator?.agentId === agent)));
    if (found.length !== 1) return { code: 2, err: found.length ? `this session is the orchestrator of ${found.length} teams: say which with --team\n` : 'no team to tidy: run it from the orchestrator\'s session, or say which with --team <team>\n' };
    id = found[0].id;
  }
  if (args.check) {
    const result = tidyTeam(store, id, { keep, dryRun: true, ...(typeof days === 'number' ? { keepDays: days } : {}), ...(typeof changes === 'number' ? { keepChanges: changes } : {}) });
    return result ? { code: 0, out: describeCheck(result), json: { team: id, sizes: result.before, due: result.due } } : { code: 1, err: `no team ${id}\n` };
  }
  const report = tidyTeam(store, id, { keep, dryRun: args.dryRun, ...(typeof days === 'number' ? { keepDays: days } : {}), ...(typeof changes === 'number' ? { keepChanges: changes } : {}) });
  return report ? { code: 0, out: describeTidy(report), json: report } : { code: 1, err: `no team ${id}\n` };
}
