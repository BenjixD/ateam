// `ateam project tidy`: the orchestrator's regular cleanup of its project, so what finished goals leave behind does not grow the context it reads.
// The record's side (specs, outcomes, memory, change log) is model/tidy.ts; this is the files: the reports of finished goals move to reports/archive/,
// and the sizes before and after. Planned, moved and recorded under the team's lock (`TeamStore.update`), so the plugin in the daemon sees it. Nothing is
// deleted: what leaves the record is written to reports/archive/tidy-<time>.md first (the goal files are rendered from the record, as goals/G<n>.md was).
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_KEEP_CHANGES, goalSets, tidyProject, type Project, type Team, type TidyResult } from '../model';
import { appendHistory } from '../worktrees';
import { projectFiles, renderGoalFile, renderProject, writeProjectFiles } from './projectFiles';
import type { TeamStore } from './store';

/** The limits the weekly check wakes the orchestrator over: PROJECT.md or memory.md above these sizes (bytes), or this many reports (or bytes of them) outside reports/archive/. */
export const TIDY_THRESHOLDS = { projectBytes: 15 * 1024, memoryBytes: 15 * 1024, reportFiles: 100, reportBytes: 2_000_000 } as const;
/** A report changed within this many days stays, whatever it mentions: its task may still be open. */
export const DEFAULT_KEEP_DAYS = 1;
const ARCHIVE = 'archive';
/** A report file is read for the goals it names up to this size; a bigger one (or one that cannot be read) is kept: its goal cannot be established. */
const READ_LIMIT = 5_000_000;
/** A report folder is searched this many levels down; what is deeper is kept. */
const DEPTH = 6;
const TEXT = /\.(md|txt|json|jsonl|log|csv|ya?ml)$|^[^.]+$/i;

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
  /** The file in reports/archive/ that holds the text taken out of the record (absent when nothing was taken out). */
  savedTo?: string;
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

/** Whether the path has a directory entry, a dangling link included. */
const occupied = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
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

/** The sizes that are over their limits, one phrase each; `only` limits it to some of PROJECT.md, project/memory.md and reports/. */
export function overLimits(sizes: Sizes, only: { project?: boolean; memory?: boolean; reports?: boolean } = { project: true, memory: true, reports: true }): string[] {
  const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
  return [
    only.project && sizes.projectBytes > TIDY_THRESHOLDS.projectBytes ? `PROJECT.md is ${kb(sizes.projectBytes)} (over ${kb(TIDY_THRESHOLDS.projectBytes)})` : '',
    only.memory && sizes.memoryBytes > TIDY_THRESHOLDS.memoryBytes ? `project/memory.md is ${kb(sizes.memoryBytes)} (over ${kb(TIDY_THRESHOLDS.memoryBytes)})` : '',
    only.reports && (sizes.reportFiles > TIDY_THRESHOLDS.reportFiles || sizes.reportBytes > TIDY_THRESHOLDS.reportBytes)
      ? `reports/ holds ${sizes.reportFiles} files, ${kb(sizes.reportBytes)} (over ${TIDY_THRESHOLDS.reportFiles} files or ${kb(TIDY_THRESHOLDS.reportBytes)})` : '',
  ].filter(Boolean);
}

/** What a tidy would take out, one phrase each (`log` counts the old change-log lines too, which are no bloat: the log is capped). */
function work(plan: { archive: number; record: TidyResult }, log: boolean): string[] {
  const { record } = plan;
  return [
    plan.archive ? `${plan.archive} report${plan.archive === 1 ? '' : 's'} of no active goal` : '',
    record.specs.length + record.outcomes.length + record.contextSections.length + record.memory.length
      ? `finished goals left ${[...record.specs.map(id => `the spec of ${id}`), ...record.outcomes.map(id => `outcome ${id}`), ...record.contextSections.map(h => `the context section "${h}"`), ...(record.memory.length ? [`${record.memory.length} memory entries`] : [])].join(', ')}` : '',
    log && record.changes ? `${record.changes} old change-log line${record.changes === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
}

/**
 * Why the cleanup is due, one phrase each; empty when it is not: something a tidy would take out (a size over its limit is named too, but alone it is no
 * reason: reports of active goals stay, so a tidy that has nothing to take out cannot make it smaller).
 */
export function dueReasons(sizes: Sizes, plan: { archive: number; record: TidyResult }): string[] {
  const found = work(plan, true);
  return found.length ? [...overLimits(sizes), ...found] : [];
}

/**
 * Why the weekly check wakes the orchestrator: an area over its limit that the tidy would make smaller (`after` is the dry run's projection), and a tidy that
 * would take something out beyond old log lines. An over-limit area it cannot shrink (reports of active goals) is no reason. Empty when it does not wake.
 */
export function wakeReasons(before: Sizes, after: Sizes, plan: { archive: number; record: TidyResult }): string[] {
  const found = work(plan, false);
  const over = overLimits(before, {
    project: after.projectBytes < before.projectBytes,
    memory: after.memoryBytes < before.memoryBytes,
    reports: after.reportFiles < before.reportFiles || after.reportBytes < before.reportBytes,
  });
  return over.length && found.length ? [...over, ...found] : [];
}

interface Scan {
  /** The latest change of the file, or of any file in the folder. */
  newest: number;
  refs: string[];
  /** Something in it could not be read or is too big to read: its goals cannot be established. */
  unknown: boolean;
}

/**
 * The readings of a file's text that its goal ids are searched in: UTF-8; UTF-16 with a byte order mark; and, for any other file with NULs (UTF-16 without a
 * mark, or binary), every plausible one (the NULs left out, UTF-16 either way round), since which it is cannot be told.
 */
function textsOf(data: Buffer): string[] {
  if (data[0] === 0xff && data[1] === 0xfe) return [data.subarray(2).toString('utf16le')];
  if (data[0] === 0xfe && data[1] === 0xff) return [Buffer.from(data.subarray(2)).swap16().toString('utf16le')];
  if (!data.includes(0)) return [data.toString('utf8')];
  const even = data.length - (data.length % 2);
  return [data.toString('latin1').replace(/\0/g, ''), data.subarray(0, even).toString('utf16le'), Buffer.from(data.subarray(0, even)).swap16().toString('utf16le')];
}

function scan(path: string, depth = 0): Scan {
  try {
    const stat = statSync(path);
    if (stat.isDirectory()) {
      if (depth >= DEPTH) return { newest: stat.mtimeMs, refs: [], unknown: true };
      return readdirSync(path).reduce<Scan>((sum, name) => {
        const inner = scan(join(path, name), depth + 1);
        return { newest: Math.max(sum.newest, inner.newest), refs: [...sum.refs, ...inner.refs], unknown: sum.unknown || inner.unknown };
      }, { newest: stat.mtimeMs, refs: [], unknown: false });
    }
    if (stat.size > READ_LIMIT) return { newest: stat.mtimeMs, refs: [], unknown: true };
    const data = readFileSync(path);
    return { newest: stat.mtimeMs, refs: textsOf(data).flatMap(text => text.match(/\bG\d+\b/g) ?? []), unknown: false };
  } catch {
    return { newest: Date.now(), refs: [], unknown: true };
  }
}

/**
 * The reports (names in reports/) that move to the archive: not changed within `keepDays` days (a folder: none of its files), not named for an active
 * goal, not mentioning one anywhere in their text, and whose goals can be established (one too big to read stays). A name the archive has stays too.
 */
export function plannedArchive(folder: string, active: Set<string>, keepDays: number, now: number, reserved: string[] = []): string[] {
  return reportNames(folder).filter(name => movable(folder, name, active, keepDays, now) && !reserved.includes(name));
}

/** Whether the report `name` goes to the archive: the rules of `plannedArchive` for one report, and the archive has no entry of that name. */
function movable(folder: string, name: string, active: Set<string>, keepDays: number, now: number): boolean {
  const found = scan(join(folder, 'reports', name));
  if (now - found.newest < keepDays * 86_400_000 || found.unknown) return false;
  const lead = /^G\d+/.exec(name)?.[0];
  if (lead && active.has(lead)) return false;
  if (found.refs.some(ref => active.has(ref))) return false;
  return !occupied(join(folder, 'reports', ARCHIVE, name));
}

/** The names the run itself makes in reports/archive/ (its note and the folder of copies): no report moves onto them. */
const reservedNames = (at: string): string[] => [noteName(at), `${noteName(at).replace(/\.md$/, '')}-goals`];

/** Moves the named reports into reports/archive/ and says which moved. Each is checked again just before it moves (a member may have written it since the plan): one that changed, or whose archive name is taken, or that cannot be moved, stays. */
function moveToArchive(folder: string, names: string[], recheck: (name: string) => boolean): string[] {
  if (!names.length) return [];
  const archive = join(folder, 'reports', ARCHIVE);
  mkdirSync(archive, { recursive: true });
  const moved: string[] = [];
  for (const name of names) {
    try {
      if (!recheck(name)) continue;
      renameSync(join(folder, 'reports', name), join(archive, name));
      moved.push(name);
    } catch {
      // stays
    }
  }
  return moved;
}

const stampOf = (at: string): string => at.replace(/[:.]/g, '-');
const noteName = (at: string): string => `tidy-${stampOf(at)}.md`;

/**
 * The project files on disk that writing `after`'s project files would lose: a goals/G<n>.md it unlinks, and a file it rewrites that is not what the
 * record rendered before (`beforeTeam`), which is a local edit.
 */
function filesToCopy(folder: string, beforeTeam: Team, after: Team): string[] {
  const wasRendered = new Map([...projectFiles(beforeTeam).map(f => [f.path, f.content] as const), ['PROJECT.md', renderProject(beforeTeam)] as const]);
  const kept = new Set(projectFiles(after).map(f => f.path));
  const goals = join(folder, 'goals');
  const unlinked = (existsSync(goals) ? readdirSync(goals) : []).filter(name => /^G\d+\.md$/.test(name) && !kept.has(`goals/${name}`)).map(name => `goals/${name}`);
  return [...unlinked, ...kept, 'PROJECT.md'].filter(path => {
    const file = join(folder, path);
    if (!existsSync(file)) return false;
    return (!kept.has(path) && path !== 'PROJECT.md') || !readFileSync(file).equals(Buffer.from(wasRendered.get(path) ?? '\0'));
  });
}

/**
 * reports/archive/tidy-<time>.md: the text the cleanup took out of the record (the goal files, outcomes, context sections, memory entries, change lines), so
 * it loses nothing. Writing the project files afterwards unlinks the goals/G<n>.md of dropped goals and rewrites every other one from the record: each of
 * those that is on disk (a dropped goal's always; a kept one when it differs from what the record rendered before, a local edit) is first copied byte for
 * byte to reports/archive/tidy-<time>-goals/, which must not exist yet. A dropped goal's spec is also rendered into the note when the file is missing or
 * differs. Throws, before anything is changed, when a file cannot be read or copied.
 */
function saveDropped(folder: string, beforeTeam: Team, after: Team, record: TidyResult, at: string): string | undefined {
  const { dropped } = record;
  const copies = `reports/${ARCHIVE}/${noteName(at).replace(/\.md$/, '')}-goals`;
  const saved = new Map<string, { copy: string; text: string }>();
  for (const path of filesToCopy(folder, beforeTeam, after)) {
    if (!saved.size) {
      mkdirSync(join(folder, 'reports', ARCHIVE), { recursive: true });
      mkdirSync(join(folder, copies));
    }
    const name = path.replace(/^goals\//, '').replace(/\//g, '-');
    copyFileSync(join(folder, path), join(folder, copies, name), constants.COPYFILE_EXCL);
    saved.set(path, { copy: `${copies}/${name}`, text: readFileSync(join(folder, path), 'utf8') });
  }
  const goalPaths = [...new Set([...record.specs.map(id => `goals/${id}.md`), ...[...saved.keys()]])];
  const goalParts = goalPaths.flatMap(path => {
    const id = /^goals\/(G\d+)\.md$/.exec(path)?.[1];
    const rendered = id && record.specs.includes(id) ? renderGoalFile(beforeTeam.project ?? { goals: [], outcomes: [] }, id) : undefined;
    const copy = saved.get(path);
    return [
      ...(copy ? [`## ${path}\n\nCopied as it was to ${copy.copy}.`] : []),
      ...(rendered !== undefined && rendered !== copy?.text ? [`## ${path} (from the record)\n\n${rendered}`] : []),
    ];
  });
  const parts = [
    ...goalParts,
    ...(dropped.outcomes.length ? [`## Outcomes\n\n${dropped.outcomes.map(o => `- ${o.id}: ${o.text}`).join('\n')}`] : []),
    ...dropped.context.map(c => `## Context section: ${c.heading}\n\n${c.text}`),
    ...(dropped.memory.length ? [`## Memory entries\n\n${dropped.memory.map(e => `- ${e.id} (${e.section}${e.goal ? `, ${e.goal}` : ''}): ${e.text}${e.key ? ` [${e.key}]` : ''}${e.quote ? ` ("${e.quote}")` : ''}`).join('\n')}`] : []),
    ...(dropped.changes.length ? [`## Change log lines\n\n${dropped.changes.map(l => `- ${l}`).join('\n')}`] : []),
  ];
  if (!parts.length) return undefined;
  const archive = join(folder, 'reports', ARCHIVE);
  mkdirSync(archive, { recursive: true });
  writeFileSync(join(archive, noteName(at)), `# Taken out of the project by \`ateam project tidy\` at ${at}\n\nNothing here is in force: it is what the record no longer carries.\n\n${parts.join('\n\n')}\n`, { flag: 'wx' });
  return `reports/${ARCHIVE}/${noteName(at)}`;
}

export interface TidyRun {
  /** Goal ids to treat as active besides the record's own. */
  keep?: string[];
  keepDays?: number;
  keepChanges?: number;
  /** Plan only: nothing is written or moved. */
  dryRun?: boolean;
  now?: Date;
  /** A dry run projects the sizes with the change log as it is (no trimming, no note), so they show only what the cleanup takes out of the rest. */
  holdLog?: boolean;
  /** Called with the planned moves, before the run saves and moves anything (a test changes a report here, as a member may while the run works). */
  afterPlan?: (planned: string[]) => void;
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

const tookOut = (record: TidyResult): boolean => record.specs.length + record.outcomes.length + record.contextSections.length + record.memory.length + record.changes > 0;

/** Tidies the team's project and folder: see the file's header. Undefined for an unknown team. */
export function tidyTeam(store: TeamStore, id: string, run: TidyRun = {}): TidyReport | undefined {
  const team = store.get(id);
  if (!team) return undefined;
  const folder = store.folder(id);
  const now = run.now ?? new Date();
  const at = now.toISOString();
  const keepDays = run.keepDays ?? DEFAULT_KEEP_DAYS;
  const keepChanges = run.keepChanges ?? DEFAULT_KEEP_CHANGES;
  const before = measure(folder);
  const alsoOf = (count: number) => (count ? `archived ${count} report${count === 1 ? '' : 's'} to reports/archive/` : undefined);

  if (run.dryRun) {
    const move = plannedArchive(folder, goalSets(team.project ?? { goals: [], outcomes: [] }, run.keep).active, keepDays, now.getTime(), reservedNames(at));
    const copy = structuredClone(team);
    copy.project ??= { goals: [], outcomes: [] };
    const record = tidyProject(copy.project, at, { keep: run.keep, keepChanges, also: alsoOf(move.length), savedTo: `reports/${ARCHIVE}/${noteName(at)}` });
    // As the run does: with nothing to move and nothing to say, nothing is written.
    if (!move.length && !record.summary) return { team: id, dryRun: true, before, after: before, record, archive: [], kept: reportNames(folder).length, due: dueReasons(before, { archive: 0, record }) };
    if (run.holdLog && copy.project) {
      if (team.project?.changes) copy.project.changes = structuredClone(team.project.changes);
      else delete copy.project.changes;
    }
    const stay = reportNames(folder).filter(name => !move.includes(name)).map(name => treeSize(join(folder, 'reports', name)));
    const archivedAfter = before.archived + move.reduce((sum, name) => sum + treeSize(join(folder, 'reports', name)).files, 0);
    const copied = filesToCopy(folder, team, copy).length;
    const archivedTotal = archivedAfter + copied + (tookOut(record) || copied ? 1 : 0);
    const after = { ...projected(copy), reportFiles: stay.reduce((sum, r) => sum + r.files, 0), reportBytes: stay.reduce((sum, r) => sum + r.bytes, 0), archived: archivedTotal };
    return { team: id, dryRun: true, before, after, record, archive: move, kept: stay.length, due: dueReasons(before, { archive: move.length, record }) };
  }

  // Nothing to do: the record is not written, so files on disk (PROJECT.md, goal files) that were edited by hand are left as they are.
  const plan = tidyTeam(store, id, { ...run, dryRun: true });
  if (plan && !plan.archive.length && !plan.record.summary) return { ...plan, dryRun: false, after: plan.before, due: [] };

  // Planned, moved and recorded under the team's lock, from the record as it is then: a goal reopened a moment ago keeps its reports and its spec.
  let record: TidyResult | undefined;
  let moved: string[] = [];
  let savedTo: string | undefined;
  store.update(id, current => {
    current.project ??= { goals: [], outcomes: [] };
    const active = goalSets(current.project, run.keep).active;
    const planned = plannedArchive(folder, active, keepDays, now.getTime(), reservedNames(at));
    run.afterPlan?.(planned);
    const options = (count: number) => ({ keep: run.keep, keepChanges, also: alsoOf(count), savedTo: `reports/${ARCHIVE}/${noteName(at)}` });
    // What goes out of the record is saved first, from a trial run of the same cleanup: a goal file that cannot be saved stops everything, with nothing moved.
    const snapshot = structuredClone(current);
    snapshot.project ??= { goals: [], outcomes: [] };
    const trial = structuredClone(current);
    trial.project ??= { goals: [], outcomes: [] };
    savedTo = saveDropped(folder, snapshot, trial, tidyProject(trial.project, at, options(planned.length)), at);
    moved = moveToArchive(folder, planned, name => !reservedNames(at).includes(name) && movable(folder, name, active, keepDays, now.getTime()));
    record = tidyProject(current.project, at, options(moved.length));
  });
  if (!record) return undefined;
  const done: TidyResult = record;
  if (done.summary) appendHistory(folder, team.name, `project ${done.summary}`, now);
  return { team: id, dryRun: false, before, after: measure(folder), record: done, archive: moved, kept: reportNames(folder).length, due: [], ...(savedTo ? { savedTo } : {}) };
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
    ...(report.savedTo ? [`The text taken out of the record is kept in ${report.savedTo}.`] : report.dryRun && tookOut(record) ? [`The text taken out of the record would be kept in reports/${ARCHIVE}/tidy-<time>.md.`] : []),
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
    const wanted = args.team;
    const starts = wanted.length >= 6 ? store.list().filter(t => t.id.startsWith(wanted)).map(t => t.id) : [];
    if (!store.get(wanted) && starts.length > 1) return { code: 2, err: `${wanted} starts ${starts.length} teams (${starts.join(', ')}): give more of the id\n` };
    id = store.get(wanted)?.id ?? starts[0];
    if (!id) return { code: 1, err: `no team ${wanted}\n` };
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
