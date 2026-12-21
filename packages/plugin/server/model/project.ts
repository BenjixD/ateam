// The project behind a team's work: changes to its context, goals and outcomes, and PROJECT.md. Pure, no file access.
import { applyGoalOps, dropGoalFile, type GoalOps } from './projectGoals';
import type { GoalStatus, Project, ProjectItem, Team } from './types';

export type ProjectItemKind = 'goal' | 'outcome';

/** A change to the project, as `project_update` takes it. */
export interface ProjectUpdate extends GoalOps {
  /** Replaces the context; an empty string clears it. */
  context?: string;
  add?: Array<{ kind: ProjectItemKind; text: string }>;
  /** New text for a goal or outcome, by id (`G1`, `O2`), and/or a goal's status: `done` (finished) or `active` (the default: reopens a done goal). */
  change?: Array<{ id: string; text?: string; status?: GoalStatus }>;
  /** Ids of goals or outcomes to drop. */
  remove?: string[];
  /** Why, in a few words: recorded with the change. */
  why?: string;
}

const PREFIX: Record<ProjectItemKind, string> = { goal: 'G', outcome: 'O' };
const MAX_TEXT = 500;
const MAX_CONTEXT = 20_000;

/** The lines `project_update` leaves in HISTORY.md: a goal marked done or reopened. */
export const goalStatusLines = (did: string[]): string[] => did.filter(line => /^G\d+ (marked done|reopened)$/.test(line)).map(line => `goal ${line}`);

export const isDone = (item: ProjectItem): boolean => item.status === 'done';

export const emptyProject = (): Project => ({ goals: [], outcomes: [] });

const listOf = (project: Project, id: string): ProjectItem[] | undefined =>
  /^G\d+$/i.test(id) ? project.goals : /^O\d+$/i.test(id) ? project.outcomes : undefined;

const nextId = (items: ProjectItem[], kind: ProjectItemKind): string =>
  `${PREFIX[kind]}${items.reduce((max, item) => Math.max(max, Number(item.id.slice(1)) || 0), 0) + 1}`;

const clean = (text: string, what: string, max = MAX_TEXT): string => {
  const out = text.trim();
  if (!out) throw new Error(`${what}: give some text.`);
  if (out.length > max) throw new Error(`${what}: at most ${max} characters (it has ${out.length}); put the detail in the context.`);
  return out;
};

/**
 * Applies `update` to `project` in place and says what changed, one short phrase each. Throws at the first change that cannot be
 * made (an unknown id, empty text), with the project possibly half changed: callers pass a copy and keep it only when nothing threw.
 */
/** `holdAscertain`: the revisions of ascertained directives in `update` are checked and kept as proposals that wait for the user (the team's approval mode is not approve-all). */
export function applyProjectUpdate(project: Project, update: ProjectUpdate, at: string, options: { holdAscertain?: boolean } = {}): string[] {
  const did: string[] = [];
  if (update.context !== undefined) {
    const context = update.context.trim();
    if (context.length > MAX_CONTEXT) throw new Error(`context: at most ${MAX_CONTEXT} characters (it has ${context.length}).`);
    if (context) project.context = context; else delete project.context;
    did.push(context ? 'context set' : 'context cleared');
  }
  for (const id of update.remove ?? []) {
    const list = listOf(project, id);
    const index = list?.findIndex(item => item.id.toLowerCase() === id.toLowerCase()) ?? -1;
    if (!list || index < 0) throw new Error(`remove ${id}: no such goal or outcome.`);
    list.splice(index, 1);
    if (list === project.goals) dropGoalFile(project, id);
    did.push(`removed ${id.toUpperCase()}`);
  }
  for (const { id, text, status } of update.change ?? []) {
    const list = listOf(project, id);
    const item = list?.find(entry => entry.id.toLowerCase() === id.toLowerCase());
    if (!item) throw new Error(`change ${id}: no such goal or outcome.`);
    if (text === undefined && status === undefined) throw new Error(`change ${id}: give text, status or both.`);
    if (status !== undefined && list !== project.goals) throw new Error(`change ${id}: only a goal has a status.`);
    if (text !== undefined) {
      item.text = clean(text, `change ${id}`);
      did.push(`changed ${item.id}`);
    }
    if (status === 'done' && item.status !== 'done') {
      item.status = 'done';
      item.doneAt = at;
      did.push(`${item.id} marked done`);
    } else if (status === 'active' && item.status === 'done') {
      delete item.status;
      delete item.doneAt;
      did.push(`${item.id} reopened`);
    }
  }
  const addedGoals: string[] = [];
  for (const { kind, text } of update.add ?? []) {
    const list = kind === 'goal' ? project.goals : project.outcomes;
    const id = nextId(list, kind);
    list.push({ id, text: clean(text, `add ${kind}`) });
    if (kind === 'goal') addedGoals.push(id);
    did.push(`added ${id}`);
  }
  applyGoalOps(project, update, at, update.why, addedGoals, did, options);
  if (did.length === 0) return did;
  const why = update.why?.trim().replace(/\s+/g, ' ').slice(0, 120);
  project.changes = [...(project.changes ?? []), `${at}: ${did.join(', ')}${why ? ` (${why})` : ''}`].slice(-50);
  project.updatedAt = at;
  return did;
}

/** The project's text for a check or a prompt: the context, then every goal and outcome. */
export function projectText(project: Project | undefined): string {
  if (!project) return '';
  return [project.context, ...project.goals.map(g => g.text), ...project.outcomes.map(o => o.text), ...project.goals.flatMap(g => specLines(project, g.id))].filter(Boolean).join('\n');
}

/** The text after `Label:` on the spec's own line, up to the next label, cut to 200 characters. */
function specField(spec: string, label: string, next: string[]): string | undefined {
  const line = spec.split('\n').find(l => l.includes(`${label}:`));
  if (!line) return undefined;
  let text = line.slice(line.indexOf(`${label}:`) + label.length + 1);
  for (const n of next) { const i = text.indexOf(` ${n}:`); if (i >= 0) text = text.slice(0, i); }
  text = text.trim().replace(/\s+/g, ' ');
  return text ? text.slice(0, 200) : undefined;
}

/** A goal's outcome and signal, as the spec says them: what a brief for it should name. */
export function specLines(project: Project, goalId: string): string[] {
  const spec = project.goalFiles?.[goalId]?.spec?.text;
  if (!spec) return [];
  return [specField(spec, 'Outcome', ['Signal', 'Criteria']), specField(spec, 'Signal', ['Criteria', 'Not', 'Horizon'])].filter((x): x is string => !!x);
}

/** The goals and outcomes in a few lines, for a prompt: `G1 ...`. Empty when there are none. */
export function projectSummary(project: Project | undefined): string {
  if (!project || (project.goals.length === 0 && project.outcomes.length === 0)) return '';
  const active = project.goals.filter(g => !isDone(g));
  const done = project.goals.filter(isDone);
  return [
    ...(active.length ? ['Goals:', ...active.flatMap(g => [`- ${g.id} ${g.text}`, ...signalLine(project, g.id)])] : []),
    ...(done.length ? ['Done goals:', ...done.map(g => `- ${g.id} ${g.text}`)] : []),
    ...(project.outcomes.length ? ['Outcomes:', ...project.outcomes.map(o => `- ${o.id} ${o.text}`)] : []),
  ].join('\n');
}

const signalLine = (project: Project, goalId: string): string[] => {
  const signal = project.goalFiles?.[goalId]?.spec ? specField(project.goalFiles[goalId].spec!.text, 'Signal', ['Criteria', 'Not', 'Horizon']) : undefined;
  return signal ? [`  Signal: ${signal}`] : [];
};

/** A file kept beside PROJECT.md (goals/G1.md, project/memory.md) as PROJECT.md lists it. */
export interface ProjectFileEntry {
  /** Relative to the team folder. */
  path: string;
  /** What it holds, in a few words. */
  about: string;
  bytes: number;
}

const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

/** PROJECT.md: the project's context, goals, outcomes and changes. The plugin writes it; it is changed with `project_update`. */
export function renderProjectFile(team: Team, files: ProjectFileEntry[] = []): string {
  const project = team.project;
  const items = (list: ProjectItem[]) => (list.length ? list.map(item => `- **${item.id}** ${item.text}`) : ['None yet.']);
  const goals = (list: ProjectItem[]): string[] => {
    const active = list.filter(g => !isDone(g));
    const done = list.filter(isDone);
    return [
      ...(active.length || !done.length ? items(active) : ['No active goals.']),
      ...(done.length ? ['', '### Done', '', ...done.map(g => `- **${g.id}** ${g.text}${g.doneAt ? ` (done ${g.doneAt.slice(0, 10)})` : ''}`)] : []),
    ];
  };
  return [
    `# Project of ${team.name}`,
    '',
    'The full context behind the team\'s work, its goals and the outcomes it expects. Written by the plugin: the orchestrator changes it with `project_update` (ask it to). History of what was done is in HISTORY.md beside this file.',
    '',
    ...(project
      ? [
        '## Context', '', project.context ?? 'None yet.', '',
        '## Goals', '', ...goals(project.goals), '',
        '## Outcomes', '', ...items(project.outcomes), '',
        ...(files.length ? ['## Files', '', 'Beside this file; written by the plugin from the project record, changed only with `project_update`.', '', ...files.map(f => `- ${f.path} - ${f.about} - ${kb(f.bytes)}`), ''] : []),
        ...(project.changes?.length ? ['## Changes', '', ...project.changes.map(line => `- ${line}`), ''] : []),
      ]
      : ['Not recorded yet: the orchestrator records the context, goals and outcomes with `project_update`.', '']),
  ].join('\n');
}
