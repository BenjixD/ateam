// Cleanup of a project's record (`ateam project tidy`): what a finished goal leaves behind that the orchestrator no longer needs to read.
// Pure, no file access. The files beside the record (reports/) are in server/team/tidy.ts.
import { dropGoalFile, forget, type ForgetOp } from './projectGoals';
import type { Project } from './types';

export const DEFAULT_KEEP_CHANGES = 10;

export interface TidyOptions {
  /** Goal ids to treat as active whatever their status (their spec, memory and reports stay). */
  keep?: string[];
  /** How many of the latest change-log lines stay. */
  keepChanges?: number;
  /** Said in the change note, after what this function did (the archived reports, which the caller moves). */
  also?: string;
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
  /** What the change note in the project says (after its time), or undefined when nothing was removed. */
  summary?: string;
}

const goalRefs = (text: string): string[] => [...text.matchAll(/\bG(\d+)\b/g)].map(m => `G${m[1]}`);

/** The goals that stay: not done, their `keep`, and the goal an entry's text names first (`G25: ...` under the id G19). */
export function activeGoals(project: Project, keep: string[] = []): Set<string> {
  const active = new Set(keep.map(id => id.trim().toUpperCase()).filter(Boolean));
  for (const goal of project.goals) {
    if (goal.status === 'done') continue;
    active.add(goal.id.toUpperCase());
    const lead = /^G\d+/.exec(goal.text.trim());
    if (lead) active.add(lead[0]);
  }
  return active;
}

/** Whether a piece of text is about finished goals only: it names goals, and none of them is active. */
export const aboutFinishedGoals = (text: string, active: Set<string>): boolean => {
  const refs = goalRefs(text);
  return refs.length > 0 && !refs.some(ref => active.has(ref));
};

/** The context without its sections (a heading and what follows it to the next heading of its level or above) whose heading names only finished goals. */
function dropContextSections(context: string, active: Set<string>): { text: string; dropped: string[] } {
  const lines = context.split('\n');
  const out: string[] = [];
  const dropped: string[] = [];
  let skipLevel = 0;
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? undefined : /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading && skipLevel && heading[1].length <= skipLevel) skipLevel = 0;
    if (heading && !skipLevel && aboutFinishedGoals(heading[2], active)) {
      skipLevel = heading[1].length;
      dropped.push(heading[2].trim());
    }
    if (!skipLevel) out.push(line);
  }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), dropped };
}

/**
 * Takes out of `project` (in place) what finished goals leave behind: their goal files (spec and questions), the outcomes and context sections that
 * are about finished goals only, the answers and lessons that belong to one goal (`scope: goal`) of a finished goal, and the oldest change-log lines.
 * Kept whatever happens: the preferences, the glossary, every answer or lesson of the whole project, and everything of an active goal. Leaves one line
 * in the change log when it removed anything.
 */
export function tidyProject(project: Project, at: string, options: TidyOptions = {}): TidyResult {
  const active = activeGoals(project, options.keep);
  const result: TidyResult = { active: [...active].sort(), specs: [], outcomes: [], contextSections: [], memory: [], changes: 0 };

  for (const id of Object.keys(project.goalFiles ?? {})) {
    if (active.has(id.toUpperCase())) continue;
    dropGoalFile(project, id);
    result.specs.push(id);
  }
  project.outcomes = project.outcomes.filter(outcome => {
    if (!aboutFinishedGoals(outcome.text, active)) return true;
    result.outcomes.push(outcome.id);
    return false;
  });
  if (project.context) {
    const { text, dropped } = dropContextSections(project.context, active);
    if (dropped.length) {
      if (text) project.context = text; else delete project.context;
      result.contextSections = dropped;
    }
  }
  const gone: ForgetOp[] = (project.memory?.entries ?? [])
    .filter(e => e.scope === 'goal' && (e.section === 'answers' || e.section === 'lessons') && e.goal !== undefined && !active.has(e.goal.toUpperCase()))
    .map(e => ({ section: e.section, id: e.id }));
  if (gone.length) {
    forget(project, gone, []);
    result.memory = gone.map(op => op.id);
  }
  const keepChanges = Math.max(0, options.keepChanges ?? DEFAULT_KEEP_CHANGES);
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
    result.summary = `tidy, dropped ${did.length ? did.join(', ') : 'nothing from the record'}${also ? `; ${also}` : ''}`;
    project.changes = [...changes.slice(result.changes), `${at}: ${result.summary}`].slice(-50);
    project.updatedAt = at;
  }
  return result;
}
