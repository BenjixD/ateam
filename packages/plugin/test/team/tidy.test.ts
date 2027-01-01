// `ateam project tidy`: the regular cleanup of a project. The record's side (specs, outcomes, context sections, memory, change log) and the files' side
// (reports moved to reports/archive/, sizes before and after), and the command that runs it.
import { chmodSync, existsSync, symlinkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { activeGoals, applyProjectUpdate, emptyProject, tidyProject, type Project, type ProjectUpdate, type Team } from '../../server/model';
import { ALWAYS_ON_RULES, buildTeamPrompt, TIDY_RULES } from '../../server/team/prompt';
import { TeamStore } from '../../server/team/store';
import { DEFAULT_KEEP_DAYS, describeTidy, dueReasons, measure, runProjectTidy, tidyTeam, wakeReasons } from '../../server/team/tidy';

const AT = '2026-12-31T10:00:00.000Z';
const spec = (goal: string) => `Spec ${goal} v1 (proposed)\nDirective: "Make it fast". Why: speed -> happy users. Outcome: pages load in a second. Signal: the p95 number on the dashboard.\nCriteria (at most 7): C1 [signal; approved] p95 under 1s; how: dashboard`;

/** A project with goals G1 (done), G2 (done), G3 (active), each with a spec, and one answer, lesson, preference and glossary entry each way. */
function build(): Project {
  const project = emptyProject();
  const up = (update: ProjectUpdate, at = '2026-12-01T00:00:00.000Z') => applyProjectUpdate(project, update, at);
  up({
    context: '## Background\n\nA web app.\n\n## Spec G1 v1 (proposed)\n\nold spec text\n\n### Detail\n\nmore of G1\n\n## Spec G3 v1\n\nthe live one\n\n## Notes\n\nkept',
    add: [{ kind: 'goal', text: 'G1: fast pages' }, { kind: 'goal', text: 'G2: cheap pages' }, { kind: 'goal', text: 'Third goal' }, { kind: 'outcome', text: 'Happy users' }, { kind: 'outcome', text: 'By morning: G1 merged and G2 scored' }, { kind: 'outcome', text: 'G3 ships and G1 stays fast' }],
  });
  up({ goal: { id: 'G1', spec: spec('G1'), version: 1 }, ask: [{ goal: 'G1', key: 'scale', text: 'How many users?', proposed: 'a thousand', cost: 'med' }] });
  up({ goal: { id: 'G2', spec: spec('G2'), version: 1 } });
  up({ goal: { id: 'G3', spec: spec('G3'), version: 1 } });
  up({ close: [{ goal: 'G1', key: 'scale', status: 'answered', answer: 'millions', quote: 'millions of users' }] });
  up({
    note: [
      { section: 'preferences', text: 'No extra round trips', quote: 'no round trips', scope: 'project' },
      { section: 'preferences', text: 'G1 only: keep it short', quote: 'short', goal: 'G1', scope: 'goal' },
      { section: 'glossary', text: 'pane = a terminal', scope: 'project' },
      { section: 'answers', text: 'Users are developers', quote: 'devs', key: 'who-are-users', goal: 'G1', scope: 'project' },
      { section: 'answers', text: 'G2 wants five tries', quote: 'five', key: 'other', goal: 'G2', scope: 'goal' },
      { section: 'lessons', text: 'G1 lesson', quote: 'lesson one', goal: 'G1', scope: 'goal' },
      { section: 'lessons', text: 'A lesson for the whole project', quote: 'always', scope: 'project' },
      { section: 'lessons', text: 'G3 lesson', quote: 'lesson three', goal: 'G3', scope: 'goal' },
    ],
  });
  up({ change: [{ id: 'G1', status: 'done' }, { id: 'G2', status: 'done' }] }, '2026-12-20T00:00:00.000Z');
  return project;
}

describe('tidyProject: what a finished goal leaves behind', () => {
  test('active goals are the ones not done, with the goal an entry names first and the ids asked to keep', () => {
    const project = build();
    expect([...activeGoals(project)]).toEqual(['G3']);
    expect([...activeGoals(project, ['g1'])].sort()).toEqual(['G1', 'G3']);
    project.goals[2].text = 'G25: renumbered';
    expect([...activeGoals(project)].sort()).toEqual(['G25', 'G3']);
  });

  test('drops the spec and questions of finished goals, the outcomes and context sections about them only, and their one-goal answers and lessons', () => {
    const project = build();
    const result = tidyProject(project, AT);
    expect(Object.keys(project.goalFiles ?? {})).toEqual(['G3']);
    expect(result.specs).toEqual(['G1', 'G2']);
    expect(project.outcomes.map(o => o.id)).toEqual(['O1', 'O3']);
    expect(result.outcomes).toEqual(['O2']);
    expect(project.context).toBe('## Background\n\nA web app.\n\n## Spec G3 v1\n\nthe live one\n\n## Notes\n\nkept');
    expect(result.contextSections).toEqual(['Spec G1 v1 (proposed)']);
    const kept = project.memory!.entries.map(e => `${e.section}:${e.text}`);
    expect(kept).toEqual([
      'answers:millions',
      'preferences:No extra round trips',
      'preferences:G1 only: keep it short',
      'glossary:pane = a terminal',
      'answers:Users are developers',
      'lessons:A lesson for the whole project',
      'lessons:G3 lesson',
    ]);
    expect(result.memory.length).toBe(2);
  });

  test('the user\'s preferences, the glossary and project-wide answers and lessons always stay, even when their goal is done', () => {
    const project = build();
    tidyProject(project, AT);
    const entries = project.memory!.entries;
    expect(entries.filter(e => e.section === 'preferences').length).toBe(2);
    expect(entries.some(e => e.section === 'glossary')).toBe(true);
    expect(entries.some(e => e.text === 'Users are developers' && e.goal === 'G1')).toBe(true);
  });

  test('asking to keep a finished goal keeps its spec, outcomes, memory and nothing is said about it', () => {
    const project = build();
    const result = tidyProject(project, AT, { keep: ['G1'] });
    expect(Object.keys(project.goalFiles ?? {})).toEqual(['G1', 'G3']);
    expect(project.outcomes.map(o => o.id)).toEqual(['O1', 'O2', 'O3']);
    expect(project.memory!.entries.some(e => e.text === 'G1 lesson')).toBe(true);
    expect(result.specs).toEqual(['G2']);
  });

  test('an answer that closed a question is forgotten on the question too, and only for the goal that was dropped', () => {
    const project = build();
    project.memory!.entries.find(e => e.text === 'G2 wants five tries')!.links = ['G3/Q1'];
    project.goalFiles!.G3.questions.push({ id: 'Q1', key: 'other', qid: 'other:x', text: 'Five?', proposed: 'no', cost: 'low', status: 'answered', answer: 'five', quote: 'five', at: AT, needAt: 'later' } as never);
    tidyProject(project, AT);
    const q = project.goalFiles!.G3.questions.find(x => x.id === 'Q1')!;
    expect(q.forgotten).toBe(true);
    expect(q.answer).toBeUndefined();
  });

  test('the change log keeps its latest lines, counting the note, and the note says what was done; a project with nothing to drop gets no note', () => {
    const project = build();
    project.changes = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const result = tidyProject(project, AT, { keepChanges: 5, also: 'archived 3 reports to reports/archive/' });
    expect(project.changes).toHaveLength(5);
    expect(project.changes!.slice(0, 4)).toEqual(['line 27', 'line 28', 'line 29'].length ? ['line 26', 'line 27', 'line 28', 'line 29'] : []);
    expect(project.changes![4]).toBe(`${AT}: ${result.summary}`);
    expect(result.summary).toMatch(/^tidy, dropped 2 specs \(G1, G2\), outcome O2, 1 context section, 2 memory entries \(.*\), 26 old change lines; archived 3 reports/);
    expect(project.updatedAt).toBe(AT);

    const again = tidyProject(project, '2026-12-31T11:00:00.000Z', { keepChanges: 5 });
    expect(again.summary).toBeUndefined();
    expect(project.changes).toHaveLength(5);
    expect(project.updatedAt).toBe(AT);
  });

  test('a heading inside a code fence does not start or end a section, and a context with only finished sections ends empty', () => {
    const project = emptyProject();
    project.goals.push({ id: 'G1', text: 'one', status: 'done' });
    project.context = '## Spec G1\n\n```\n## Not a heading, G1\n```\n\nstill G1';
    tidyProject(project, AT);
    expect(project.context).toBeUndefined();
    project.context = 'Intro\n\n```\n## Spec G1\n```\n\n## Spec G1 v2\ntext';
    tidyProject(project, AT);
    expect(project.context).toBe('Intro\n\n```\n## Spec G1\n```');
  });

  test('a section of finished goals that holds a section of an active goal keeps that one, and a goal the record never had is not taken for a finished one', () => {
    const project = build();
    project.context = '## G1 migration\n\nold\n\n### G3 follow-up\n\nlive\n\n### G1 cleanup\n\nold too\n\n## G9 plan\n\nfuture';
    project.outcomes.push({ id: 'O4', text: 'G9 ships' } as never);
    tidyProject(project, AT);
    expect(project.context).toBe('### G3 follow-up\n\nlive\n\n## G9 plan\n\nfuture');
    expect(project.outcomes.map(o => o.id)).toContain('O4');
  });

  test('a finished goal\'s section whose text names an active or unknown goal stays whole, and a number in a goal\'s title makes no other goal finished, at no cost', () => {
    const project = build();
    project.context = '## G1 migration\n\nG3 rollout is still blocked.\n\n## G2 notes\n\nplain old text';
    project.goals.push({ id: 'G4', text: 'G20261231: migrate reporting' });
    const started = Date.now();
    const result = tidyProject(project, AT);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(project.context).toBe('## G1 migration\n\nG3 rollout is still blocked.');
    expect(result.contextSections).toEqual(['G2 notes']);
    expect(project.outcomes.map(o => o.id)).toEqual(['O1', 'O3']);
    project.outcomes.push({ id: 'O9', text: 'G20000 done' } as never);
    tidyProject(project, AT);
    expect(project.outcomes.map(o => o.id)).toContain('O9');
  });

  test('the change log never holds more than its cap: what --keep-changes above it would push out is archived too', () => {
    const project = build();
    project.changes = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    const result = tidyProject(project, AT, { keepChanges: 80 });
    expect(project.changes).toHaveLength(50);
    expect(result.dropped.changes.length + project.changes.length).toBe(51 - 0);
    expect(result.dropped.changes.length).toBe(result.changes);
    expect([...result.dropped.changes, ...project.changes.slice(0, -1)]).toEqual(Array.from({ length: 50 }, (_, i) => `line ${i}`));
  });

  test('an outcome that names no goal stays, and so does one that names an active goal', () => {
    const project = build();
    tidyProject(project, AT);
    expect(project.outcomes.map(o => o.text)).toEqual(['Happy users', 'G3 ships and G1 stays fast']);
  });
});

let home: string;
let store: TeamStore;
const ID = 'b042ae78-244e-5f2d-9508-a23e8c39a6b1';
const folder = () => store.folder(ID);
const DAY = 86_400_000;
const NOW = new Date('2026-12-31T12:00:00Z');

const team = (project: Project, extra: Partial<Team> = {}): Team => ({ id: ID, name: 'Tidy team', directory: '/d', workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00Z', members: [], project, ...extra });

function report(name: string, text: string, ageDays = 10): void {
  mkdirSync(join(folder(), 'reports'), { recursive: true });
  const path = join(folder(), 'reports', name);
  writeFileSync(path, text);
  const when = new Date(NOW.getTime() - ageDays * DAY);
  utimesSync(path, when, when);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-teams-tidy-'));
  store = new TeamStore(join(home, 'teams'), undefined);
  store.upsert(ID, () => team(build(), { orchestrator: { agentId: 'a-orch', sessionId: 'ses_orch' } as never }));
  report('T-1-coder.md', 'Did G1 work.');
  report('T-2-coder.md', 'Did G3 work and mentioned G1.');
  report('T-3-coder.md', 'No goal named here.');
  report('T-4-coder.md', 'G1 again, but fresh.', 0);
  report('G3-design.md', 'no mention in the text');
  report('G1-design.md', 'G1 design');
  mkdirSync(join(folder(), 'reports', 'G1-tools'));
  writeFileSync(join(folder(), 'reports', 'G1-tools', 'a.txt'), 'x');
  for (const path of [join(folder(), 'reports', 'G1-tools', 'a.txt'), join(folder(), 'reports', 'G1-tools')]) utimesSync(path, new Date(NOW.getTime() - 10 * DAY), new Date(NOW.getTime() - 10 * DAY));
  mkdirSync(join(folder(), 'reports', 'archive'));
  writeFileSync(join(folder(), 'reports', 'archive', 'old.md'), 'already archived');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const names = () => readdirSync(join(folder(), 'reports')).sort();

describe('tidyTeam: the files', () => {
  test('moves the reports that name no active goal to reports/archive/, keeps the others and the recent ones, and deletes nothing', () => {
    const before = measure(folder());
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(out.archive.sort()).toEqual(['G1-design.md', 'G1-tools', 'T-1-coder.md', 'T-3-coder.md']);
    expect(names()).toEqual(['G3-design.md', 'T-2-coder.md', 'T-4-coder.md', 'archive']);
    expect(readdirSync(join(folder(), 'reports', 'archive')).filter(n => !n.startsWith('tidy-')).sort()).toEqual(['G1-design.md', 'G1-tools', 'T-1-coder.md', 'T-3-coder.md', 'old.md']);
    expect(readFileSync(join(folder(), 'reports', 'archive', 'T-1-coder.md'), 'utf8')).toBe('Did G1 work.');
    expect(out.kept).toBe(3);
    expect(before.reportFiles).toBe(7);
    expect(out.after.reportFiles).toBe(3);
    expect(out.after.archived).toBe(8);
    expect(DEFAULT_KEEP_DAYS).toBe(1);
  });

  test('updates the record under the store, regenerates PROJECT.md and memory.md, and leaves a note in the change log and HISTORY.md', () => {
    const out = tidyTeam(store, ID, { now: NOW })!;
    const saved = store.get(ID)!.project!;
    expect(Object.keys(saved.goalFiles ?? {})).toEqual(['G3']);
    expect(saved.changes!.at(-1)).toContain('tidy, dropped 2 specs (G1, G2), outcome O2');
    expect(saved.changes!.at(-1)).toContain('archived 4 reports to reports/archive/');
    const project = readFileSync(join(folder(), 'PROJECT.md'), 'utf8');
    expect(project).not.toContain('Spec G1 v1');
    expect(project).not.toContain('By morning');
    expect(existsSync(join(folder(), 'goals', 'G1.md'))).toBe(false);
    expect(out.savedTo).toBe(`reports/archive/tidy-2026-12-31T12-00-00-000Z.md`);
    expect(existsSync(join(folder(), 'goals', 'G3.md'))).toBe(true);
    const memory = readFileSync(join(folder(), 'project', 'memory.md'), 'utf8');
    expect(memory).toContain('No extra round trips');
    expect(memory).not.toContain('G2 wants five tries');
    expect(readFileSync(join(folder(), 'HISTORY.md'), 'utf8')).toMatch(/project tidy, dropped 2 specs \(G1, G2\)/);
    expect(out.after.memoryBytes).toBeLessThan(out.before.memoryBytes);
  });

  test('a dry run changes nothing and says the sizes it would leave', () => {
    const snapshot = readFileSync(join(folder(), 'team.json'), 'utf8');
    const out = tidyTeam(store, ID, { now: NOW, dryRun: true })!;
    expect(out.dryRun).toBe(true);
    expect(out.archive).toHaveLength(4);
    expect(readFileSync(join(folder(), 'team.json'), 'utf8')).toBe(snapshot);
    expect(names()).toEqual(['G1-design.md', 'G1-tools', 'G3-design.md', 'T-1-coder.md', 'T-2-coder.md', 'T-3-coder.md', 'T-4-coder.md', 'archive']);
    expect(existsSync(join(folder(), 'HISTORY.md'))).toBe(false);
    const real = tidyTeam(store, ID, { now: NOW })!;
    expect(out.after).toEqual(real.after);
    expect(describeTidy(out)).toMatch(/Would tidy .*dry run: nothing changed/);
  });

  test('running it again has nothing to do and writes no note', () => {
    tidyTeam(store, ID, { now: NOW });
    const changes = store.get(ID)!.project!.changes;
    const again = tidyTeam(store, ID, { now: NOW })!;
    expect(again.archive).toEqual([]);
    expect(again.record.summary).toBeUndefined();
    expect(store.get(ID)!.project!.changes).toEqual(changes);
    expect(describeTidy(again)).toContain('none to archive');
  });

  test('keep: a finished goal\'s reports and spec stay, and a report changed within --keep-days stays', () => {
    const out = tidyTeam(store, ID, { now: NOW, keep: ['G1'], keepDays: 20 })!;
    expect(out.archive).toEqual([]);
    expect(Object.keys(store.get(ID)!.project!.goalFiles ?? {})).toEqual(['G1', 'G3']);
  });

  test('a team without a project, or without reports, is tidied without error; an unknown team is undefined', () => {
    store.update(ID, t => { delete t.project; });
    rmSync(join(folder(), 'reports'), { recursive: true });
    expect(tidyTeam(store, ID, { now: NOW })!.archive).toEqual([]);
    expect(tidyTeam(store, 'nope', { now: NOW })).toBeUndefined();
  });

  test('a report of a same-named file already in the archive is not overwritten', () => {
    writeFileSync(join(folder(), 'reports', 'archive', 'T-1-coder.md'), 'older copy');
    tidyTeam(store, ID, { now: NOW });
    expect(readFileSync(join(folder(), 'reports', 'archive', 'T-1-coder.md'), 'utf8')).toBe('older copy');
    expect(existsSync(join(folder(), 'reports', 'T-1-coder.md'))).toBe(true);
  });
});

describe('tidyTeam: nothing is lost', () => {
  const noteFile = () => readdirSync(join(folder(), 'reports', 'archive')).find(n => /^tidy-.*\.md$/.test(n))!;

  test('what it takes out of the record (the goal files, outcomes, context sections, memory entries, old change lines) is readable in reports/archive/ afterwards', () => {
    const goalFile = readFileSync(join(folder(), 'goals', 'G1.md'), 'utf8');
    store.update(ID, t => { t.project!.changes = Array.from({ length: 15 }, (_, i) => `change ${i}`); });
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(existsSync(join(folder(), 'goals', 'G1.md'))).toBe(false);
    const note = readFileSync(join(folder(), 'reports', 'archive', noteFile()), 'utf8');
    expect(note).toContain('## goals/G1.md\n\nCopied as it was');
    expect(note).toContain('## goals/G2.md\n\nCopied as it was');
    expect(readFileSync(join(folder(), 'reports', 'archive', noteFile().replace(/\.md$/, '-goals'), 'G1.md'), 'utf8')).toBe(goalFile);
    expect(goalFile).toContain('p95 under 1s');
    expect(note).toContain('By morning: G1 merged and G2 scored');
    expect(note).toContain('## Context section: Spec G1 v1 (proposed)');
    expect(note).toContain('old spec text');
    expect(note).toContain('G2 wants five tries');
    expect(note).toContain('G1 lesson');
    expect(note).toContain('change 0');
    expect(note).not.toContain('No extra round trips');
    expect(out.record.summary).toContain(`its text is in ${out.savedTo}`);
    expect(describeTidy(out)).toContain(`kept in ${out.savedTo}`);
  });

  test('a run that takes nothing out of the record writes no note file', () => {
    tidyTeam(store, ID, { now: NOW });
    const files = readdirSync(join(folder(), 'reports', 'archive')).filter(n => n.startsWith('tidy-'));
    const again = tidyTeam(store, ID, { now: new Date(NOW.getTime() + 1000) })!;
    expect(again.savedTo).toBeUndefined();
    expect(readdirSync(join(folder(), 'reports', 'archive')).filter(n => n.startsWith('tidy-'))).toEqual(files);
  });

  test('a report that cannot be moved because the archive has its name stays, and is not counted or noted as archived', () => {
    writeFileSync(join(folder(), 'reports', 'archive', 'T-1-coder.md'), 'older copy');
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(out.archive).not.toContain('T-1-coder.md');
    expect(out.record.summary).toContain('archived 3 reports');
    expect(store.get(ID)!.project!.changes!.at(-1)).toContain('archived 3 reports');
  });
});

describe('tidyTeam: goal files on disk', () => {
  test('a goals/G<n>.md that writing the project unlinks is copied byte for byte first, a restored one without a spec and a non-UTF-8 one included, and one that differs from the record is rendered too', () => {
    writeFileSync(join(folder(), 'goals', 'G1.md'), 'hand edited G1 text');
    writeFileSync(join(folder(), 'goals', 'G9.md'), Buffer.from([0xff, 0xfe, 0x47, 0x00, 0x39, 0x00]));
    writeFileSync(join(folder(), 'goals', 'notes.md'), 'not a goal file');
    const out = tidyTeam(store, ID, { now: NOW })!;
    const note = readFileSync(join(folder(), out.savedTo!), 'utf8');
    const copies = join(folder(), 'reports', 'archive', 'tidy-2026-12-31T12-00-00-000Z-goals');
    expect(readFileSync(join(copies, 'G1.md'), 'utf8')).toBe('hand edited G1 text');
    expect([...readFileSync(join(copies, 'G9.md'))]).toEqual([0xff, 0xfe, 0x47, 0x00, 0x39, 0x00]);
    expect(readdirSync(copies).sort()).toEqual(['G1.md', 'G2.md', 'G9.md']);
    expect(note).toContain('## goals/G1.md (from the record)');
    expect(note).toContain('## goals/G9.md\n\nCopied as it was to reports/archive/tidy-2026-12-31T12-00-00-000Z-goals/G9.md');
    expect(existsSync(join(folder(), 'goals', 'G9.md'))).toBe(false);
    expect(existsSync(join(folder(), 'goals', 'notes.md'))).toBe(true);
  });

  test('a kept goal file or memory.md that was edited by hand is copied before it is rewritten from the record, and one that was not is not copied', () => {
    writeFileSync(join(folder(), 'goals', 'G3.md'), 'local edit of the live goal');
    writeFileSync(join(folder(), 'project', 'memory.md'), 'local edit of memory');
    const out = tidyTeam(store, ID, { now: NOW })!;
    const copies = join(folder(), 'reports', 'archive', 'tidy-2026-12-31T12-00-00-000Z-goals');
    expect(readFileSync(join(copies, 'G3.md'), 'utf8')).toBe('local edit of the live goal');
    expect(readFileSync(join(copies, 'project-memory.md'), 'utf8')).toBe('local edit of memory');
    expect(readFileSync(join(folder(), out.savedTo!), 'utf8')).toContain('## goals/G3.md\n\nCopied as it was');
    expect(readFileSync(join(folder(), 'goals', 'G3.md'), 'utf8')).not.toContain('local edit');
    const again = tidyTeam(store, ID, { now: new Date(NOW.getTime() + 5000) })!;
    expect(again.savedTo).toBeUndefined();
    writeFileSync(join(folder(), 'PROJECT.md'), 'a hand-added standing line');
    const noop = tidyTeam(store, ID, { now: new Date(NOW.getTime() + 6000) })!;
    expect(noop.archive).toEqual([]);
    expect(readFileSync(join(folder(), 'PROJECT.md'), 'utf8')).toBe('a hand-added standing line');
    expect(tidyTeam(store, ID, { now: new Date(NOW.getTime() + 7000), dryRun: true })).toMatchObject({ archive: [], after: noop.after });
    expect(existsSync(join(folder(), 'reports', 'archive', 'tidy-2026-12-31T12-00-05-000Z-goals'))).toBe(false);
  });

  test('PROJECT.md edited by hand is copied before tidy rewrites it, and the dry run counts that copy and the note the same way the run does', () => {
    writeFileSync(join(folder(), 'PROJECT.md'), 'a hand-added standing line');
    const dry = tidyTeam(store, ID, { now: NOW, dryRun: true })!;
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(readFileSync(join(folder(), 'reports', 'archive', 'tidy-2026-12-31T12-00-00-000Z-goals', 'PROJECT.md'), 'utf8')).toBe('a hand-added standing line');
    expect(dry.after.archived).toBe(out.after.archived);
  });

  test('a retained goal file edited by hand is copied when something else is tidied, and the dry run and the run count the archive the same', () => {
    writeFileSync(join(folder(), 'goals', 'G3.md'), 'local edit');
    const dry = tidyTeam(store, ID, { now: NOW, dryRun: true })!;
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(dry.after.archived).toBe(out.after.archived);
  });

  test('a report named like the note this run writes is not moved over it, and neither is one whose archive name is a dangling link', () => {
    report('tidy-2026-12-31T12-00-00-000Z.md', 'an old report');
    symlinkSync('/nonexistent-target', join(folder(), 'reports', 'archive', 'T-3-coder.md'));
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(readFileSync(join(folder(), out.savedTo!), 'utf8')).toContain('Nothing here is in force');
    expect(existsSync(join(folder(), 'reports', 'tidy-2026-12-31T12-00-00-000Z.md'))).toBe(true);
    expect(out.archive).not.toContain('tidy-2026-12-31T12-00-00-000Z.md');
    expect(out.archive).not.toContain('T-3-coder.md');
    expect(existsSync(join(folder(), 'reports', 'T-3-coder.md'))).toBe(true);
  });

  test('a report edited after the plan is checked again just before it moves: it stays, is not counted as moved, and the dry run does not forecast the move onto the run\'s own note', () => {
    report('tidy-2026-12-31T12-00-00-000Z.md', 'an old report');
    report('tidy-2026-12-31T12-00-00-000Z-goals', 'an old report too');
    const dry = tidyTeam(store, ID, { now: NOW, dryRun: true })!;
    expect(dry.archive).not.toContain('tidy-2026-12-31T12-00-00-000Z.md');
    expect(dry.archive).not.toContain('tidy-2026-12-31T12-00-00-000Z-goals');
    const out = tidyTeam(store, ID, {
      now: NOW,
      afterPlan: planned => {
        expect(planned).toContain('T-1-coder.md');
        expect(planned).toContain('T-3-coder.md');
        writeFileSync(join(folder(), 'reports', 'T-1-coder.md'), 'now it names G3');
        writeFileSync(join(folder(), 'reports', 'T-3-coder.md'), 'edited again, still names no goal');
        utimesSync(join(folder(), 'reports', 'T-3-coder.md'), new Date(NOW.getTime() + 1000), new Date(NOW.getTime() + 1000));
      },
    })!;
    expect(out.archive).not.toContain('T-1-coder.md');
    expect(out.archive).not.toContain('T-3-coder.md');
    expect(out.record.summary).toContain(`archived ${out.archive.length} report`);
    expect(readFileSync(join(folder(), 'reports', 'T-1-coder.md'), 'utf8')).toBe('now it names G3');
    expect(existsSync(join(folder(), 'reports', 'archive', 'T-1-coder.md'))).toBe(false);
  });

  test('an archive folder of the same time that already exists is never written into: the earlier backup and the live files survive, and the run stops', () => {
    const dir = join(folder(), 'reports', 'archive', 'tidy-2026-12-31T12-00-00-000Z-goals');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'G1.md'), 'previous backup');
    writeFileSync(join(folder(), 'goals', 'G1.md'), 'live bytes');
    expect(() => tidyTeam(store, ID, { now: NOW })).toThrow();
    expect(readFileSync(join(dir, 'G1.md'), 'utf8')).toBe('previous backup');
    expect(readFileSync(join(folder(), 'goals', 'G1.md'), 'utf8')).toBe('live bytes');
    expect(names()).toContain('T-1-coder.md');
  });

  test('a goal file that cannot be read stops the tidy before anything is moved or changed', () => {
    chmodSync(join(folder(), 'goals', 'G1.md'), 0o000);
    try {
      const snapshot = readFileSync(join(folder(), 'team.json'), 'utf8');
      expect(() => tidyTeam(store, ID, { now: NOW })).toThrow();
      expect(readFileSync(join(folder(), 'team.json'), 'utf8')).toBe(snapshot);
      expect(names()).toContain('T-1-coder.md');
      expect(existsSync(join(folder(), 'goals', 'G1.md'))).toBe(true);
    } finally {
      chmodSync(join(folder(), 'goals', 'G1.md'), 0o644);
    }
  });
});

describe('tidyTeam: which reports stay', () => {
  test('a text report of any extension that mentions an active goal stays, and a binary one is matched by its name', () => {
    report('T-50.markdown', 'about G3');
    report('T-51.html', '<p>G3</p>');
    report('T-52.html', '<p>G1</p>');
    writeFileSync(join(folder(), 'reports', 'T-53.bin'), Buffer.from([0, 1, 2, 71, 49]));
    utimesSync(join(folder(), 'reports', 'T-53.bin'), new Date(NOW.getTime() - 10 * DAY), new Date(NOW.getTime() - 10 * DAY));
    for (const [name, data, age] of [['T-54.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('about G3', 'utf16le')]), 10], ['T-55.txt', Buffer.from('about G1', 'utf16le'), 10]] as const) {
      writeFileSync(join(folder(), 'reports', name), data);
      utimesSync(join(folder(), 'reports', name), new Date(NOW.getTime() - age * DAY), new Date(NOW.getTime() - age * DAY));
    }
    const utf16 = (text: string, be = false) => { const le = Buffer.from(text, 'utf16le'); return be ? Buffer.from(le).swap16() : le; };
    for (const [name, data] of [['T-56.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), utf16('关于G3')])], ['T-57.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), utf16('关于G3', true)])], ['T-58.txt', utf16('about G3')], ['T-59.txt', utf16('about G1', true)], ['T-60.txt', utf16('关于G3')], ['T-61.txt', Buffer.concat([utf16('关于'.repeat(200)), utf16('G3')])], ['T-62.txt', utf16('关于G1')], ['T-63.txt', utf16(`${'关于'.repeat(1100)}G3`)]] as const) {
      writeFileSync(join(folder(), 'reports', name), data);
      utimesSync(join(folder(), 'reports', name), new Date(NOW.getTime() - 10 * DAY), new Date(NOW.getTime() - 10 * DAY));
    }
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(out.archive).toEqual(expect.arrayContaining(['T-52.html', 'T-53.bin', 'T-55.txt', 'T-59.txt']));
    expect(out.archive).toContain('T-62.txt');
    for (const kept of ['T-56.txt', 'T-57.txt', 'T-58.txt', 'T-60.txt', 'T-61.txt', 'T-63.txt']) expect(out.archive).not.toContain(kept);
    expect(out.archive).not.toContain('T-54.txt');
    expect(out.archive).not.toContain('T-50.markdown');
    expect(out.archive).not.toContain('T-51.html');
  });

  const old = (path: string) => utimesSync(path, new Date(NOW.getTime() - 10 * DAY), new Date(NOW.getTime() - 10 * DAY));

  test('a big report that mentions an active goal stays, however big; one too big to read stays too, for its goals cannot be established', () => {
    report('T-big-active.md', `${'x '.repeat(400_000)}\nG3`);
    report('T-big-finished.md', `${'x '.repeat(400_000)}\nG1`);
    report('T-huge.md', 'y'.repeat(5_100_000));
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(out.archive).toContain('T-big-finished.md');
    expect(out.archive).not.toContain('T-big-active.md');
    expect(out.archive).not.toContain('T-huge.md');
  });

  test('a folder is kept when any file in it changed within the days asked, or any text in it mentions an active goal, even if the folder itself looks old', () => {
    for (const [dir, file, text, age] of [['T-recent-inside', 'new.md', 'G1', 0], ['T-mentions', 'deep/a.md', 'see G3', 10], ['T-finished', 'a.md', 'G1 only', 10]] as const) {
      mkdirSync(join(folder(), 'reports', dir, ...file.split('/').slice(0, -1)), { recursive: true });
      const path = join(folder(), 'reports', dir, ...file.split('/'));
      writeFileSync(path, text);
      const when = new Date(NOW.getTime() - age * DAY);
      utimesSync(path, when, when);
      old(join(folder(), 'reports', dir));
    }
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(out.archive).toContain('T-finished');
    expect(out.archive).not.toContain('T-recent-inside');
    expect(out.archive).not.toContain('T-mentions');
  });

  test('the reports are planned from the record as it is under the lock: a goal reopened since the last read keeps its reports and its spec', () => {
    const real = store.get.bind(store);
    let first = true;
    store.get = ((id: string) => {
      const team = real(id);
      if (first && team) {
        first = false;
        store.update(ID, t => { delete t.project!.goals.find(g => g.id === 'G1')!.status; });
      }
      return real(id);
    }) as typeof store.get;
    const out = tidyTeam(store, ID, { now: NOW })!;
    expect(out.archive).not.toContain('T-1-coder.md');
    expect(Object.keys(store.get(ID)!.project!.goalFiles ?? {})).toContain('G1');
  });
});

describe('when tidy is due', () => {
  test('a size over its limit, a report of no active goal, or something a finished goal left makes it due; a tidied project is not', () => {
    const sizes = measure(folder());
    expect(dueReasons(sizes, { archive: 0, record: tidyProject(emptyProject(), AT) })).toEqual([]);
    const none = { archive: 0, record: tidyProject(emptyProject(), AT) };
    const some = { archive: 2, record: tidyProject(emptyProject(), AT) };
    expect(dueReasons({ ...sizes, memoryBytes: 16_000 }, none)).toEqual([]);
    expect(dueReasons({ ...sizes, memoryBytes: 16_000 }, some)[0]).toMatch(/^project\/memory.md is 15.6 KB \(over 15.0 KB\)/);
    expect(dueReasons({ ...sizes, projectBytes: 16_000 }, some)[0]).toMatch(/^PROJECT.md is/);
    expect(dueReasons({ ...sizes, reportFiles: 101 }, some)[0]).toMatch(/^reports\/ holds 101 files.*over 100 files/);
    expect(dueReasons({ ...sizes, reportFiles: 100, projectBytes: 15_360 }, some)).toEqual(['2 reports of no active goal']);
    const logOnly = emptyProject();
    logOnly.changes = Array.from({ length: 12 }, (_, i) => `line ${i}`);
    expect(dueReasons(sizes, { archive: 0, record: tidyProject(logOnly, AT) })).toEqual(['3 old change-log lines']);
    expect(dueReasons(sizes, { archive: 0, record: tidyProject(logOnly, AT) })).toEqual([]);
    expect(dueReasons(sizes, { archive: 3, record: tidyProject(emptyProject(), AT) })).toEqual(['3 reports of no active goal']);
    expect(dueReasons(sizes, { archive: 0, record: tidyProject(build(), AT) })[0]).toMatch(/^finished goals left the spec of G1, the spec of G2, outcome O2, the context section "Spec G1 v1 \(proposed\)", 2 memory entries/);
  });
});

describe('when the weekly check wakes the orchestrator', () => {
  const plain = { ...measure('/nonexistent'), projectBytes: 5_000, memoryBytes: 5_000, reportFiles: 10, reportBytes: 1_000 };
  const small = emptyProject();

  test('only an area over its limit that the tidy makes smaller, and something it takes out besides old log lines; an over-limit nothing can shrink wakes nobody', () => {
    const logOnly = emptyProject();
    logOnly.changes = Array.from({ length: 12 }, (_, i) => `line ${i}`);
    const reports = { ...plain, reportFiles: 101 };
    const fewer = { ...reports, reportFiles: 96 };
    expect(wakeReasons(reports, reports, { archive: 0, record: tidyProject(small, AT) })).toEqual([]);
    expect(wakeReasons(reports, reports, { archive: 0, record: tidyProject(logOnly, AT) })).toEqual([]);
    expect(wakeReasons(reports, fewer, { archive: 5, record: tidyProject(emptyProject(), AT) })).toEqual([expect.stringMatching(/^reports\/ holds 101 files/), '5 reports of no active goal']);
    expect(wakeReasons({ ...plain, reportFiles: 100 }, { ...plain, reportFiles: 95 }, { archive: 5, record: tidyProject(emptyProject(), AT) })).toEqual([]);
  });

  test('an over-limit area that is not the one the cleanup shrinks does not count: 101 reports of an active goal with a small finished-goal outcome, and a big PROJECT.md with one report to archive', () => {
    const many = { ...plain, reportFiles: 101 };
    const outcome = tidyProject(build(), AT);
    expect(wakeReasons(many, { ...many, projectBytes: 4_000 }, { archive: 0, record: outcome })).toEqual([]);
    const big = { ...plain, projectBytes: 16_000 };
    expect(wakeReasons(big, { ...big, reportFiles: 9 }, { archive: 1, record: tidyProject(emptyProject(), AT) })).toEqual([]);
    expect(wakeReasons(big, { ...big, projectBytes: 9_000 }, { archive: 0, record: outcome })[0]).toMatch(/^PROJECT.md is 15.6 KB/);
  });
});

describe('ateam project tidy', () => {
  const env = { OPENCODE_SESSION_ID: 'ses_orch' } as NodeJS.ProcessEnv;

  test('finds the team of this session, says it is due with --check, and changes nothing', () => {
    const out = runProjectTidy({ check: true }, store, env);
    expect(out.code).toBe(0);
    expect(out.out).toMatch(/Tidy is due: .*reports? of no active goal/);
    expect(names()).toContain('G1-design.md');
    expect((out.json as { due: string[] }).due.length).toBeGreaterThan(0);
  });

  test('runs the cleanup, then says it is not due; --team takes the id or its start', () => {
    const run = runProjectTidy({ team: ID.slice(0, 8), keepDays: '1' }, store, {});
    expect(run.code).toBe(0);
    expect(run.out).toContain('Tidied team');
    expect(run.out).toMatch(/PROJECT\.md\s+[\d.]+ KB -> [\d.]+ KB/);
    expect(runProjectTidy({ check: true }, store, env).out).toContain('Tidy is not due.');
  });

  test('refuses what it cannot do: no team, an unknown team, a bad goal id or number', () => {
    expect(runProjectTidy({}, store, {})).toMatchObject({ code: 2, err: expect.stringContaining('no team to tidy') });
    expect(runProjectTidy({ team: 'nonexistent' }, store, {})).toMatchObject({ code: 1, err: 'no team nonexistent\n' });
    expect(runProjectTidy({ team: ID, keep: 'G1,x' }, store, {})).toMatchObject({ code: 2, err: expect.stringContaining('"X"') });
    expect(runProjectTidy({ team: ID, keepDays: 'soon' }, store, {})).toMatchObject({ code: 2, err: expect.stringContaining('--keep-days takes a number') });
    expect(names()).toContain('G1-design.md');
  });

  test('an id start that fits two teams is refused, and nothing is tidied', () => {
    store.upsert('b042ae78-ffff-0000-0000-000000000000', () => team(emptyProject(), { id: 'b042ae78-ffff-0000-0000-000000000000' }));
    const out = runProjectTidy({ team: 'b042ae78' }, store, {});
    expect(out).toMatchObject({ code: 2, err: expect.stringContaining('starts 2 teams') });
    expect(names()).toContain('T-1-coder.md');
    expect(runProjectTidy({ team: ID }, store, {}).code).toBe(0);
  });

  test('--dry-run prints the plan and moves nothing', () => {
    const out = runProjectTidy({ team: ID, dryRun: true }, store, {});
    expect(out.out).toContain('dry run');
    expect(names()).toContain('T-1-coder.md');
  });
});

describe('cleanup is a duty of every orchestrator', () => {
  const read = (file: string) => readFileSync(join(__dirname, '../..', file), 'utf8');
  const input = (label: string, extra = {}) => ({ meta: { teamId: 'big-change', label }, teamFile: '/t/team/TEAM.md', templatesDir: '/templates', ...extra });

  test('its rules are in the orchestrator\'s prompt, adopted or not, and in the team-status skill; a member does not get them', () => {
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(TIDY_RULES);
    expect(buildTeamPrompt(input('coder-1'))).not.toContain(TIDY_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(TIDY_RULES);
    expect(read('agents/orchestrator.md')).not.toContain(TIDY_RULES);
  });

  test('they name the triggers (a goal done, a file grown large, the weekly tidy), the commands and what stays', () => {
    expect(TIDY_RULES).toContain('right after you mark a goal done');
    expect(TIDY_RULES).toContain('PROJECT.md, project/memory.md or reports/ grown large');
    expect(TIDY_RULES).toContain('Weekly tidy check');
    expect(TIDY_RULES).toContain('`ateam project tidy --check`');
    expect(TIDY_RULES).toContain('`ateam project tidy`');
    expect(TIDY_RULES).toContain('reports/archive/');
    expect(TIDY_RULES).toContain('the user\'s preferences, the glossary and every project-wide answer');
    expect(TIDY_RULES).toContain('never trim memory by hand');
  });

  test('an always-on orchestrator, which deletes nothing, tidies weekly as the one exception', () => {
    expect(ALWAYS_ON_RULES).toContain('Delete nothing');
    expect(ALWAYS_ON_RULES).toContain('The one exception is your own cleanup, `ateam project tidy`');
    expect(ALWAYS_ON_RULES).toContain('deletes no file');
    expect(ALWAYS_ON_RULES).toContain('"[team tidy] Weekly tidy check" prompt wakes you');
  });

  test('the command is in the help text', () => {
    const usage = readFileSync(join(__dirname, '../../bin/agent-teams.ts'), 'utf8');
    expect(usage).toContain('ateam project tidy [--check] [--dry-run]');
    expect(usage).toContain('project tidy: the orchestrator\'s regular cleanup');
    expect(usage).toContain('--keep-days <n>');
  });
});
