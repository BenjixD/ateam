// The files beside PROJECT.md: goals/G<n>.md (a goal's spec, its question queue and the log of its versions) and project/memory.md
// (answers, preferences, lessons, glossary). They are a view of the project record in team.json, regenerated on every write: the
// plugin is their only writer and nothing reads them back as truth, so a crash between the two writes is repaired by the next call.
// A project that never used specs, questions or memory has none of them, and its PROJECT.md is what it always was.
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { goalFileOf, inScope, MEMORY_SECTIONS, renderProjectFile, usesFiles } from '../model';
import { specTextOf } from '../model/projectGoals';
import { parseSpecs } from '../model/specParse';
import type { AscertainedRevision, GoalQuestion, MemoryEntry, MemorySection, Project, ProjectFileEntry, Team } from '../model';
import { writeFileAtomic } from '../shared';

/** What a read of the project returns at most beyond PROJECT.md itself, in characters (about 3k tokens). */
const READ_BUDGET = 12_000;

const NOTE = 'Written by the plugin from the project record; it is changed only with `project_update`. Do not edit it by hand.';
const MEMORY_PATH = 'project/memory.md';
const goalPath = (id: string) => `goals/${id}.md`;
const day = (at: string | undefined) => (at ? at.slice(0, 10) : '');

const TITLES: Record<MemorySection, string> = { answers: 'Answers', preferences: 'Preferences', lessons: 'Lessons', glossary: 'Glossary' };

const questionLine = (q: GoalQuestion): string => {
  const tags = [q.status === 'open' ? 'queued' : q.status === 'asked' ? `asked ${day(q.askedAt)}` : `${q.auto ? 'assumed automatically' : q.forgotten ? 'answered, forgotten' : q.status} ${day(q.closedAt)}`, q.cost, ...(q.needAt ? [`needed at: ${q.needAt}`] : [])];
  return [
    `- ${q.id} [${tags.join(', ')}] ${q.key}: ${q.text} (proposed: ${q.proposed})`,
    ...(q.status === 'answered' && q.answer !== undefined ? [`  Answer: ${q.answer}${q.quote ? ` - the user: "${q.quote}"` : ''}`] : []),
  ].join('\n');
};

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** Text that is not ours (the user's words, a member's finding) inside the file: its later lines are quoted, so an unclosed code fence or a heading in it ends with it and never takes the spec below with it. */
const quoted = (text: string): string => text.replace(/\r?\n/g, '\n> ');

const revisionLine = (r: AscertainedRevision): string => `- v${r.version} (${day(r.at)}) ${r.kind}${r.ref ? ` ${r.ref}` : ''}: ${oneLine(r.note)}${r.quote ? ` - the user: "${oneLine(r.quote)}"` : ''}`;

/** The verbatim directive as the goal's spec holds it, beside the ascertained one. Only a goal that has an ascertained directive shows either. */
function directiveLines(project: Project, id: string): string[] {
  const ascertained = goalFileOf(project, id)?.ascertained;
  if (!ascertained) return [];
  const spec = goalFileOf(project, id)?.spec;
  const verbatim = spec ? parseSpecs(specTextOf(spec), spec.directive).filter(s => s.goal === id.toUpperCase()).pop()?.directive : undefined;
  return [
    '## Directive',
    '',
    `Verbatim (the user's words, never changed by a revision): ${verbatim === undefined ? 'not in the spec yet' : quoted(verbatim)}`,
    '',
    `Ascertained v${ascertained.version} (${day(ascertained.updatedAt)}): ${quoted(ascertained.text)}`,
    ...(ascertained.implied.length ? ['', 'Implied concepts:', ...ascertained.implied.map(item => `- ${oneLine(item)}`)] : []),
    '',
  ];
}

/** A revision of the ascertained directive that waits for the user's yes (the team's approval mode is manual). */
function pendingLines(project: Project, id: string): string[] {
  const pending = goalFileOf(project, id)?.ascertainedPending;
  if (!pending) return [];
  const source = `${pending.kind}${pending.ref ? ` ${pending.ref}` : ''}`;
  return [
    "## Ascertained directive: waiting for the user's yes",
    '',
    `Proposed (${day(pending.proposedAt)}, from ${source}): ${quoted(pending.text)}`,
    ...(pending.implied?.length ? ['', 'Implied concepts:', ...pending.implied.map(item => `- ${oneLine(item)}`)] : []),
    ...(pending.quote ? ['', `The user: "${oneLine(pending.quote)}"`] : []),
    '',
    'It is not in force: the user confirms it (or not) on a manual team, and on any other the orchestrator settles it itself; either way with `ascertainPending`.',
    '',
  ];
}

/** goals/G<n>.md. */
export function renderGoalFile(project: Project, id: string): string {
  const goal = project.goals.find(g => g.id === id);
  const file = goalFileOf(project, id);
  const questions = file?.questions ?? [];
  const group = (...status: GoalQuestion['status'][]) => questions.filter(q => status.includes(q.status)).map(questionLine);
  const section = (title: string, lines: string[]) => (lines.length ? [`### ${title}`, '', ...lines, ''] : []);
  return [
    `# ${id}${goal ? `: ${goal.text}` : ''}`,
    '',
    NOTE,
    '',
    ...directiveLines(project, id),
    ...pendingLines(project, id),
    file?.spec ? `## Spec v${file.spec.version} (${day(file.spec.updatedAt)})` : '## Spec',
    '',
    file?.spec ? specTextOf(file.spec) : 'None yet.',
    '',
    '## Questions',
    '',
    ...(questions.length ? [...section('Open and asked', group('open', 'asked')), ...section('Answered', group('answered')), ...section('Assumed', group('assumed')), ...section('Dropped', group('dropped'))] : ['None.', '']),
    ...(file?.spec?.log.length ? ['## Versions', '', ...file.spec.log.map(line => `- ${line}`), ''] : []),
    ...(file?.ascertained ? ['## Ascertained directive versions', '', ...file.ascertained.revisions.map(revisionLine), ''] : []),
  ].join('\n');
}

const entryLine = (project: Project, e: MemoryEntry): string => {
  const where = [e.scope === 'goal' ? `only ${e.goal}` : e.goal ? `from ${e.goal}` : 'project', day(e.at)].join(', ');
  const expired = inScope(project, e) ? '' : ' (not carried for 5 goals: an assumption, not a fact)';
  const body = e.section === 'answers' ? `${e.key ?? 'note'}${e.question ? `: ${e.question}` : ''} -> ${e.text}` : e.text;
  return `- ${e.id} [${where}] ${body}${e.quote ? ` - the user: "${e.quote}"` : ''}${expired}`;
};

const memorySection = (project: Project, section: MemorySection, only?: (e: MemoryEntry) => boolean): string[] => {
  const entries = (project.memory?.entries ?? []).filter(e => e.section === section && (only?.(e) ?? true));
  return [`## ${TITLES[section]}`, '', ...(entries.length ? entries.map(e => entryLine(project, e)) : ['None yet.']), ''];
};

/** project/memory.md. */
function renderMemoryFile(team: Team): string {
  const project = team.project!;
  return [
    `# Memory of ${team.name}`,
    '',
    `${NOTE} What the user said, in their words, that outlasts one goal.`,
    '',
    ...MEMORY_SECTIONS.flatMap(section => memorySection(project, section)),
  ].join('\n');
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

interface Rendered extends ProjectFileEntry {
  content: string;
}

/** Every file the project has, rendered. Empty for a project that never used goal specs, questions or memory. */
export function projectFiles(team: Team): Rendered[] {
  const project = team.project;
  if (!project || !usesFiles(project)) return [];
  const out: Rendered[] = [];
  for (const goal of project.goals) {
    const file = goalFileOf(project, goal.id);
    if (!file) continue;
    const open = file.questions.filter(q => q.status === 'open' || q.status === 'asked').length;
    const closed = file.questions.length - open;
    const about = [file.spec ? `spec v${file.spec.version}` : 'no spec yet', ...(file.ascertained ? [`ascertained v${file.ascertained.version}`] : []), ...(open ? [count(open, 'open question')] : []), ...(closed ? [`${closed} closed`] : [])].join(', ');
    const content = renderGoalFile(project, goal.id);
    out.push({ path: goalPath(goal.id), about, bytes: Buffer.byteLength(content), content });
  }
  if (project.memory) {
    const per = (section: MemorySection, word: string) => count(project.memory!.entries.filter(e => e.section === section).length, word);
    const content = renderMemoryFile(team);
    out.push({ path: MEMORY_PATH, about: [per('answers', 'answer'), per('preferences', 'preference'), per('lessons', 'lesson'), per('glossary', 'term')].join(', '), bytes: Buffer.byteLength(content), content });
  }
  return out;
}

/** PROJECT.md, with the index of the files beside it when there are any. */
export function renderProject(team: Team): string {
  return renderProjectFile(team, projectFiles(team));
}

/** Writes the files, and removes the goal files of goals that are gone. Never touches a project that has none (no folder is made). */
export function writeProjectFiles(folder: string, team: Team): void {
  const files = projectFiles(team);
  const goals = join(folder, 'goals');
  if (existsSync(goals)) {
    const keep = new Set(files.map(f => f.path.slice('goals/'.length)));
    for (const name of readdirSync(goals)) if (/^G\d+\.md$/.test(name) && !keep.has(name)) rmSync(join(goals, name), { force: true });
  }
  for (const file of files) {
    mkdirSync(join(folder, file.path, '..'), { recursive: true });
    writeFileAtomic(join(folder, file.path), file.content);
  }
}

/**
 * What a read of the project returns: PROJECT.md, then the always-read set (the preferences, the glossary, the answers still in scope,
 * the goal files, the most recently changed first), within `budget` characters beyond PROJECT.md. What does not fit is named by its
 * path: the file is there to read.
 */
export function renderRead(team: Team, budget = READ_BUDGET): string {
  const head = renderProject(team);
  const project = team.project;
  if (!project || !usesFiles(project)) return head;
  const parts: Array<{ name: string; text: string }> = [];
  for (const section of ['preferences', 'glossary', 'answers'] as MemorySection[]) {
    if (project.memory?.entries.some(e => e.section === section && inScope(project, e))) parts.push({ name: `${MEMORY_PATH} (${TITLES[section].toLowerCase()})`, text: memorySection(project, section, e => inScope(project, e)).join('\n') });
  }
  const newest = (id: string) => goalFileOf(project, id)?.spec?.updatedAt ?? goalFileOf(project, id)?.questions.reduce((last, q) => (q.createdAt > last ? q.createdAt : last), '') ?? '';
  const goals = project.goals.filter(g => goalFileOf(project, g.id)).sort((a, b) => newest(b.id).localeCompare(newest(a.id)) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  for (const goal of goals) parts.push({ name: goalPath(goal.id), text: renderGoalFile(project, goal.id) });
  let left = budget;
  const shown: string[] = [];
  const skipped: string[] = [];
  for (const part of parts) {
    if (part.text.length + 2 <= left) { shown.push(part.text); left -= part.text.length + 2; } else skipped.push(part.name);
  }
  return [head, ...(shown.length ? ['', '---', '', 'Always read (the files beside PROJECT.md): ', '', ...shown] : []), ...(skipped.length ? ['', `Not shown here (over ${budget} characters): ${skipped.join(', ')}. Read the file.`] : [])].join('\n');
}
