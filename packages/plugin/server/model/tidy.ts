// Cleanup of a project's record (`ateam project tidy`): what a finished goal leaves behind that the orchestrator no longer needs to read.
// Pure, no file access. The files beside the record (reports/) are in server/team/tidy.ts.
import { dropGoalFile, forget, type ForgetOp } from './projectGoals';
import type { MemoryEntry, Project, ProjectItem } from './types';

export const DEFAULT_KEEP_CHANGES = 10;
/** The change log never holds more lines than this (the project record's own cap). */
export const MAX_CHANGES = 50;

export interface TidyOptions {
  /** Goal ids to treat as active whatever their status (their spec, memory and reports stay). */
  keep?: string[];
  /** How many of the latest change-log lines stay. */
  keepChanges?: number;
  /** Said in the change note, after what this function did (the archived reports, which the caller moves). */
  also?: string;
  /** Where the caller kept the text that was dropped from the record: the change note says so when something was dropped. */
  savedTo?: string;
}

/** What `tidyProject` took out of the record: kept by the caller in the archive, so a cleanup loses nothing. */
export interface TidyDropped {
  outcomes: ProjectItem[];
  context: Array<{ heading: string; text: string }>;
  memory: MemoryEntry[];
  changes: string[];
}

/** What `tidyProject` took out, as ids and counts. */
export interface TidyResult {
  /** The goals that are still being worked on: their spec, outcomes, memory and reports stay. */
  active: string[];
  specs: string[];
  outcomes: string[];
  contextSections: string[];
  memory: string[];
  changes: number;
  dropped: TidyDropped;
  /** What the change note in the project says (after its time), or undefined when nothing was removed. */
  summary?: string;
}

/** The goals that stay, and which ids are known to be finished. Any other id (one not made yet, say) is neither, and nothing about it is dropped. */
export interface GoalSets {
  active: Set<string>;
  isFinished: (id: string) => boolean;
}

const goalRefs = (text: string): string[] => [...text.matchAll(/\bG(\d+)\b/g)].map(m => `G${m[1]}`);
const numberOf = (id: string): number => Number(/\d+/.exec(id)?.[0] ?? 0);

/**
 * Active: not done, the `keep` ids, and the goal an entry's text names first (`G25: ...` under the id G19). Finished: done and not active, and every
 * id below the highest goal id the project has that no goal carries any more (a goal that was removed, its number not made again). A number in a
 * goal's text never makes another id finished.
 */
export function goalSets(project: Project, keep: string[] = []): GoalSets {
  const active = new Set(keep.map(id => id.trim().toUpperCase()).filter(Boolean));
  const known = new Set<string>();
  const done = new Set<string>();
  for (const goal of project.goals) {
    const lead = /^G\d+/.exec(goal.text.trim())?.[0];
    for (const id of [goal.id.toUpperCase(), ...(lead ? [lead] : [])]) {
      known.add(id);
      if (goal.status === 'done') done.add(id); else active.add(id);
    }
  }
  const highest = project.goals.reduce((most, goal) => Math.max(most, numberOf(goal.id)), 0);
  const isFinished = (id: string): boolean => {
    const key = id.toUpperCase();
    return !active.has(key) && (done.has(key) || (!known.has(key) && numberOf(key) < highest));
  };
  return { active, isFinished };
}

export const activeGoals = (project: Project, keep: string[] = []): Set<string> => goalSets(project, keep).active;

/** Whether a piece of text is about finished goals only: it names goals, and every one of them is known to be finished. */
export const aboutFinishedGoals = (text: string, sets: GoalSets): boolean => {
  const refs = goalRefs(text);
  return refs.length > 0 && refs.every(sets.isFinished);
};

/**
 * The context without its sections (a heading and what follows it to the next heading of its level or above) whose heading names finished goals only
 * and whose text names no goal that is not finished. A subsection of one that names a goal that is not finished stays, with what follows it.
 */
function dropContextSections(context: string, sets: GoalSets): { text: string; dropped: TidyDropped['context'] } {
  const out: string[] = [];
  const dropped: TidyDropped['context'] = [];
  let skipLevel = 0;
  let fenced = false;
  let current: { heading: string; lines: string[] } | undefined;
  const close = () => {
    if (current) {
      const text = current.lines.join('\n');
      if (goalRefs(text).every(sets.isFinished)) dropped.push({ heading: current.heading, text: text.trim() });
      else out.push(...current.lines);
    }
    current = undefined;
  };
  for (const line of context.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? undefined : /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading && skipLevel) {
      const refs = goalRefs(heading[2]);
      if (heading[1].length <= skipLevel || (refs.length > 0 && !aboutFinishedGoals(heading[2], sets))) {
        skipLevel = 0;
        close();
      }
    }
    if (heading && !skipLevel && aboutFinishedGoals(heading[2], sets)) {
      skipLevel = heading[1].length;
      current = { heading: heading[2].trim(), lines: [] };
    }
    if (skipLevel) current?.lines.push(line); else out.push(line);
  }
  close();
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), dropped };
}

/**
 * Takes out of `project` (in place) what finished goals leave behind: their goal files (spec and questions), the outcomes and context sections that
 * are about finished goals only, the answers and lessons that belong to one goal (`scope: goal`) of a finished goal, and the oldest change-log lines.
 * Kept whatever happens: the preferences, the glossary, every answer or lesson of the whole project, and everything of an active goal. Leaves one line
 * in the change log when it removed anything.
 */
export function tidyProject(project: Project, at: string, options: TidyOptions = {}): TidyResult {
  const sets = goalSets(project, options.keep);
  const result: TidyResult = { active: [...sets.active].sort(), specs: [], outcomes: [], contextSections: [], memory: [], changes: 0, dropped: { outcomes: [], context: [], memory: [], changes: [] } };

  for (const id of Object.keys(project.goalFiles ?? {})) {
    if (!sets.isFinished(id)) continue;
    dropGoalFile(project, id);
    result.specs.push(id);
  }
  project.outcomes = project.outcomes.filter(outcome => {
    if (!aboutFinishedGoals(outcome.text, sets)) return true;
    result.outcomes.push(outcome.id);
    result.dropped.outcomes.push(outcome);
    return false;
  });
  if (project.context) {
    const { text, dropped } = dropContextSections(project.context, sets);
    if (dropped.length) {
      if (text) project.context = text; else delete project.context;
      result.contextSections = dropped.map(d => d.heading);
      result.dropped.context = dropped;
    }
  }
  const gone = (project.memory?.entries ?? [])
    .filter(e => e.scope === 'goal' && (e.section === 'answers' || e.section === 'lessons') && e.goal !== undefined && sets.isFinished(e.goal));
  if (gone.length) {
    const ops: ForgetOp[] = gone.map(e => ({ section: e.section, id: e.id }));
    const copies = gone.map(e => structuredClone(e));
    forget(project, ops, []);
    result.memory = ops.map(op => op.id);
    result.dropped.memory = copies;
  }
  const keepChanges = Math.min(MAX_CHANGES, Math.max(0, options.keepChanges ?? DEFAULT_KEEP_CHANGES));
  const changes = project.changes ?? [];
  const others = [
    result.specs.length ? `${result.specs.length} spec${result.specs.length === 1 ? '' : 's'} (${result.specs.join(', ')})` : '',
    result.outcomes.length ? `outcome${result.outcomes.length === 1 ? '' : 's'} ${result.outcomes.join(', ')}` : '',
    result.contextSections.length ? `${result.contextSections.length} context section${result.contextSections.length === 1 ? '' : 's'}` : '',
    result.memory.length ? `${result.memory.length} memory entr${result.memory.length === 1 ? 'y' : 'ies'} (${result.memory.join(', ')})` : '',
  ].filter(Boolean);
  const also = options.also?.trim();
  if (others.length || also || changes.length > keepChanges) {
    // The note counts among the lines that stay.
    result.changes = Math.max(0, changes.length + 1 - keepChanges);
    const did = [...others, ...(result.changes ? [`${result.changes} old change line${result.changes === 1 ? '' : 's'}`] : [])];
    const saved = did.length && options.savedTo ? `its text is in ${options.savedTo}` : '';
    result.summary = `tidy, dropped ${did.length ? did.join(', ') : 'nothing from the record'}${[also, saved].filter(Boolean).map(t => `; ${t}`).join('')}`;
    result.dropped.changes = changes.slice(0, result.changes);
    project.changes = [...changes.slice(result.changes), `${at}: ${result.summary}`].slice(-MAX_CHANGES);
    project.updatedAt = at;
  }
  return result;
}
