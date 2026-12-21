// goals/G<n>.md and project/memory.md: a view of the project record, rebuilt on every write; PROJECT.md of an old project is unchanged.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { applyProjectUpdate, emptyProject, renderProjectFile, type ProjectUpdate } from '../../server/model';
import { projectUpdateTool } from '../../server/team/projectTool';
import type { TeamStore } from '../../server/team/store';
import { renderProject, renderRead } from '../../server/team/projectFiles';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

let clock: Date;
beforeEach(() => { clock = new Date('2026-12-17T10:00:00Z'); });
const run = (input: Record<string, unknown>) => {
  const tool = projectUpdateTool(h.store, undefined, () => clock);
  const agent = hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
  return tool.execute(tool.input.parse(input), { agent, paseo: h.paseo.api, signal: new AbortController().signal });
};
const folder = () => h.store.folder('guess');
const read = (path: string) => readFileSync(join(folder(), path), 'utf8');
const SPEC = 'Spec G1 v1 (proposed)\nDirective: "Make it fast". Why: speed -> happy users. Outcome: pages load in a second. Signal: the p95 number on the dashboard.\nCriteria (at most 7): C1 [signal; approved] p95 under 1s; how: dashboard';

const first = () => run({
  context: 'A web app',
  add: [{ kind: 'goal', text: 'Fast pages' }, { kind: 'outcome', text: 'Happy users' }],
  goal: { id: 'new', spec: SPEC, version: 1 },
  ask: [
    { goal: 'new', key: 'loss-acceptable', text: 'Is losing an event acceptable?', proposed: 'no', cost: 'high', needAt: 'T-3 the queue' },
    { goal: 'new', key: 'scale', text: 'How many users?', proposed: 'about a thousand', cost: 'med' },
  ],
  asked: [{ goal: 'new', key: 'loss-acceptable' }],
  why: 'the request',
});

describe('a project that never used specs, questions or memory', () => {
  test('PROJECT.md is exactly what it was, and no folder or file is made beside it', async () => {
    h = harness(['p1'], [member('p1')]);
    const result = await run({ context: 'A number game', add: [{ kind: 'goal', text: 'Guess in 7 tries' }, { kind: 'outcome', text: 'A winner' }], why: 'the request' });
    expect(result.text).toContain('Project updated: context set, added G1, added O1. ');
    expect(read('PROJECT.md')).toBe([
      '# Project of Guess',
      '',
      'The full context behind the team\'s work, its goals and the outcomes it expects. Written by the plugin: the orchestrator changes it with `project_update` (ask it to). History of what was done is in HISTORY.md beside this file.',
      '',
      '## Context',
      '',
      'A number game',
      '',
      '## Goals',
      '',
      '- **G1** Guess in 7 tries',
      '',
      '## Outcomes',
      '',
      '- **O1** A winner',
      '',
      '## Changes',
      '',
      '- 2026-12-17T10:00:00.000Z: context set, added G1, added O1 (the request)',
      '',
    ].join('\n'));
    expect(readdirSync(folder()).sort()).toEqual(['HISTORY.md', 'PROJECT.md', 'TEAM.md', 'team.json'].filter(name => existsSync(join(folder(), name))));
    expect(existsSync(join(folder(), 'goals'))).toBe(false);
    expect(existsSync(join(folder(), 'project'))).toBe(false);
    expect(renderProject(h.team())).toBe(renderProjectFile(h.team()));
    expect((await run({})).text).toBe(`${h.store.projectFilePath('guess')}:\n\n${read('PROJECT.md')}`);
    expect(h.team().project!.reads).toBeUndefined();
  });
});

describe('a goal with an ascertained directive', () => {
  // On approve-all a revision applies at once; on any other mode it waits for the user (projectTool.test.ts, G12 C7).
  const approveAll = () => { const made = harness(['p1'], [member('p1')]); made.store.update('guess', t => { t.charter!.approval = 'approve-all'; }); return made; };
  test('goals/G<n>.md shows the verbatim directive beside the ascertained one, then each version with its source; the sidebar snapshot is fed by the same record', async () => {
    h = approveAll();
    await first();
    const result = await run({ ascertain: [{ goal: 'G1', text: 'Pages that feel fast (assumed)', implied: ['perceived speed'], kind: 'climb' }] });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('G1 ascertained v1 (climb)');
    await run({ close: [{ goal: 'G1', key: 'loss-acceptable', status: 'answered', answer: 'no loss', quote: 'never lose an event' }] });
    await run({ ascertain: [{ goal: 'G1', text: 'Pages that feel fast and never lose an event', kind: 'answer', ref: 'Q1', note: 'loss is not acceptable' }] });
    const file = read('goals/G1.md');
    expect(file).toContain('## Directive\n\nVerbatim (the user\'s words, never changed by a revision): "Make it fast"');
    expect(file).toContain('Ascertained v2 (2026-12-17): Pages that feel fast and never lose an event');
    expect(file).toContain('Implied concepts:\n- perceived speed');
    expect(file).toContain('## Ascertained directive versions\n\n- v1 (2026-12-17) climb: first draft\n- v2 (2026-12-17) answer Q1: loss is not acceptable');
    expect(file.indexOf('## Directive')).toBeLessThan(file.indexOf('## Spec v1'));
    expect(file).toContain(SPEC);
    expect(read('PROJECT.md')).toMatch(/- goals\/G1\.md - spec v1, ascertained v2, /);
  });

  test('the implied concepts are listed, and an undo by the user is a version with their words', async () => {
    h = approveAll();
    await first();
    await run({ ascertain: [{ goal: 'G1', text: 'Fast and cheap', implied: ['cost matters', 'cheap hosting'], kind: 'climb' }] });
    await run({ ascertain: [{ goal: 'G1', text: 'Fast', implied: [], kind: 'user', quote: 'I never said cheap', note: 'undo' }] });
    const file = read('goals/G1.md');
    expect(file).toContain('Ascertained v2 (2026-12-17): Fast\n\n## Spec');
    expect(file).toContain('- v2 (2026-12-17) user: undo - the user: "I never said cheap"');
    await run({ ascertain: [{ goal: 'G1', text: 'Fast and cheap', implied: ['cost matters'], kind: 'user', quote: 'cheap too' }] });
    expect(read('goals/G1.md')).toContain('Implied concepts:\n- cost matters\n');
  });

  test('text that is not ours in the file (an unclosed code fence, a heading, a table) stays quoted, so the spec below it is never taken into it', async () => {
    h = approveAll();
    await first();
    await run({ ascertain: [{ goal: 'G1', text: 'Fast\n\n## Example layout\n\nSpec G1 v9 (proposed)\n~~~\nexample', implied: ['a\n~~~ b'], kind: 'climb' }] });
    await run({ ascertain: [{ goal: 'G1', text: 'Fast', kind: 'user', quote: 'one\n~~~\ntwo', note: 'back\n```' }] });
    const file = read('goals/G1.md');
    const lines = file.split('\n');
    expect(lines.filter(line => /^\s{0,3}(~~~|```)/.test(line))).toEqual([]);
    expect(file).toContain('Ascertained v2');
    expect(lines.indexOf('## Spec v1 (2026-12-17)')).toBeGreaterThan(0);
    expect(file).toContain('- v2 (2026-12-17) user: back ``` - the user: "one ~~~ two"');
  });

  test('a goal file without an ascertained directive is exactly what it was: no Directive section and no versions', async () => {
    h = approveAll();
    await first();
    const file = read('goals/G1.md');
    expect(file).not.toContain('## Directive');
    expect(file).not.toContain('Ascertained');
    expect(read('PROJECT.md')).not.toContain('ascertained');
  });

  test('a rejected revision changes nothing and says why', async () => {
    h = approveAll();
    await first();
    const before = read('goals/G1.md');
    const result = await run({ ascertain: [{ goal: 'G1', text: 'x', kind: 'answer', ref: 'Q1' }] });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain('there is no ascertained directive yet');
    expect(read('goals/G1.md')).toBe(before);
  });
});

describe('a project with specs, questions and memory', () => {
  test('the record round-trips through team.json, and the files are written beside PROJECT.md', async () => {
    h = harness(['p1'], [member('p1')]);
    const result = await first();
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Project updated: context set, added G1, added O1, G1 spec v1, G1 Q1 queued (loss-acceptable), G1 Q2 queued (scale), G1 Q1 asked. ');
    expect(result.text).toContain('Open questions: G1 Q1 loss-acceptable [asked]; G1 Q2 scale [queued]. ');
    const saved = JSON.parse(read('team.json')).project;
    expect(saved.goalFiles.G1.spec).toMatchObject({ version: 1, text: SPEC });
    expect(saved.goalFiles.G1.questions.map((q: { id: string; status: string }) => `${q.id} ${q.status}`)).toEqual(['Q1 asked', 'Q2 open']);
    expect(h.store.get('guess')!.project).toEqual(saved);

    const goalFile = read('goals/G1.md');
    expect(goalFile).toContain('# G1: Fast pages');
    expect(goalFile).toContain('## Spec v1 (2026-12-17)');
    expect(goalFile).toContain(SPEC);
    expect(goalFile).toContain('- Q1 [asked 2026-12-17, high, needed at: T-3 the queue] loss-acceptable: Is losing an event acceptable? (proposed: no)');
    expect(goalFile).toContain('- Q2 [queued, med] scale: How many users? (proposed: about a thousand)');
    expect(goalFile).toContain('- v1 (2026-12-17): the request');
    expect(existsSync(join(folder(), 'project'))).toBe(false);

    const index = read('PROJECT.md');
    expect(index).toContain('## Files');
    expect(index).toMatch(/- goals\/G1\.md - spec v1, 2 open questions - \d+(\.\d)? (B|KB)\n/);
    expect(index).not.toContain('memory.md');
  });

  test('an answer and a preference reach project/memory.md, with the user\'s words; the index lists it', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ close: [{ goal: 'G1', key: 'loss-acceptable', status: 'answered', answer: 'no loss', quote: 'we can never lose an event' }], note: [{ section: 'preferences', text: 'Do not ask about naming', quote: 'stop asking me names', scope: 'project' }, { section: 'glossary', text: 'pane = an iTerm tab', scope: 'project' }] });
    const memory = read('project/memory.md');
    expect(memory).toContain('# Memory of Guess');
    expect(memory).toContain('- A1 [from G1, 2026-12-17] loss-acceptable: Is losing an event acceptable? -> no loss - the user: "we can never lose an event"');
    expect(memory).toContain('- P1 [project, 2026-12-17] Do not ask about naming - the user: "stop asking me names"');
    expect(memory).toContain('- W1 [project, 2026-12-17] pane = an iTerm tab');
    expect(memory).toContain('## Lessons\n\nNone yet.');
    expect(read('PROJECT.md')).toMatch(/- project\/memory\.md - 1 answer, 1 preference, 0 lessons, 1 term - /);
    expect(read('goals/G1.md')).toContain('Answer: no loss - the user: "we can never lose an event"');
  });

  test('the files are byte-stable: saving the same record again writes the same bytes', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ note: [{ section: 'lessons', text: 'Default to 5 tries', quote: 'no, 5', goal: 'G1', scope: 'goal' }] });
    const before = ['PROJECT.md', 'goals/G1.md', 'project/memory.md'].map(read);
    h.store.save(h.store.get('guess')!);
    h.store.save(h.store.get('guess')!);
    expect(['PROJECT.md', 'goals/G1.md', 'project/memory.md'].map(read)).toEqual(before);
  });

  test('a file that was changed or deleted by hand is rebuilt by the next write: the record is the truth', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    writeFileSync(join(folder(), 'goals/G1.md'), 'edited by hand');
    await run({ note: [{ section: 'glossary', text: 'a term', scope: 'project' }] });
    expect(read('goals/G1.md')).toContain('## Spec v1');
    expect(read('goals/G1.md')).not.toContain('edited by hand');
  });

  test('removing a goal removes its file, and only its file', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ add: [{ kind: 'goal', text: 'Cheap' }], goal: { id: 'new', spec: 'Spec G2 v1', version: 1 } });
    writeFileSync(join(folder(), 'goals/notes.md'), 'mine');
    expect(existsSync(join(folder(), 'goals/G2.md'))).toBe(true);
    await run({ remove: ['G1'] });
    expect(existsSync(join(folder(), 'goals/G1.md'))).toBe(false);
    expect(existsSync(join(folder(), 'goals/G2.md'))).toBe(true);
    expect(read('goals/notes.md')).toBe('mine');
    expect(read('PROJECT.md')).not.toContain('G1.md');
  });
});

describe('reading the project', () => {
  test('a read returns PROJECT.md, the preferences, the glossary, the answers in scope and the goal files, and counts as a turn', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ note: [{ section: 'preferences', text: 'Keep messages short', quote: 'shorter please', scope: 'project' }, { section: 'glossary', text: 'pane = an iTerm tab', scope: 'project' }] });
    const reads = String((await run({})).text);
    expect(reads.indexOf('# Project of Guess')).toBeLessThan(reads.indexOf('## Preferences'));
    expect(reads.indexOf('## Preferences')).toBeLessThan(reads.indexOf('## Glossary'));
    expect(reads.indexOf('## Glossary')).toBeLessThan(reads.indexOf('# G1: Fast pages'));
    expect(reads).toContain('Keep messages short');
    expect(reads).toContain('Spec v1');
    expect(reads).not.toContain('## Lessons');
    expect(h.team().project!.reads).toBe(1);
    await run({});
    expect(h.team().project!.reads).toBe(2);
  });

  test('a question asked and not closed is assumed by the plugin on the second read after, and the read says so', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    expect((await run({})).text).not.toContain('Assumed since');
    clock = new Date('2026-12-18T10:00:00Z');
    const text = (await run({})).text;
    expect(text).toContain('Assumed since you last read it: G1 Q1 (loss-acceptable) assumed: not answered in 2 turns, so "no" stands.');
    expect(read('goals/G1.md')).toContain('- Q1 [assumed automatically 2026-12-18, high, needed at: T-3 the queue]');
    expect(h.team().project!.goalFiles!.G1.questions[0]).toMatchObject({ status: 'assumed', auto: true });
  });

  test('an answer unused for 5 goals leaves the read, stays in memory.md marked as an assumption', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ close: [{ goal: 'G1', key: 'loss-acceptable', status: 'answered', answer: 'no loss', quote: 'never lose an event' }] });
    expect((await run({})).text).toContain('no loss');
    await run({ add: Array.from({ length: 5 }, (_, i) => ({ kind: 'goal', text: `Later ${i}` })) });
    expect((await run({})).text).not.toContain('## Answers');
    expect(read('project/memory.md')).toContain('(not carried for 5 goals: an assumption, not a fact)');
  });

  test('asking again for an answer in scope is refused with the answer, and counts as carrying it', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ close: [{ goal: 'G1', key: 'loss-acceptable', status: 'answered', answer: 'no loss', quote: 'never lose an event' }], add: [{ kind: 'goal', text: 'Second' }] });
    await run({ add: Array.from({ length: 3 }, (_, i) => ({ kind: 'goal', text: `More ${i}` })) });
    const refused = await run({ ask: [{ goal: 'G2', key: 'loss-acceptable', text: 'Loss ok?', proposed: 'no', cost: 'high' }] });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Not changed: ask G2 loss-acceptable: already answered (A1, G1, 2026-12-17): "no loss" (the user: "never lose an event")') });
    expect(h.team().project!.goalFiles!.G2).toBeUndefined();
    expect(h.team().project!.memory!.entries[0].usedGoal).toBe(5);
  });

  test('beyond the budget a file is named, not cut: PROJECT.md always comes first', async () => {
    h = harness(['p1'], [member('p1')]);
    await run({ add: [{ kind: 'goal', text: 'One' }, { kind: 'goal', text: 'Two' }, { kind: 'goal', text: 'Three' }] });
    const big = (n: number) => `Spec G${n} v1\nOutcome: ${'word '.repeat(700)}`;
    for (const n of [1, 2, 3]) {
      clock = new Date(`2026-12-${10 + n}T10:00:00Z`);
      await run({ goal: { id: `G${n}`, spec: big(n), version: 1 } });
    }
    const text = renderRead(h.team(), 8_000);
    const shown = ['G3', 'G2', 'G1'].filter(id => text.includes(`# ${id}:`));
    expect(shown).toEqual(['G3', 'G2', 'G1'].slice(0, shown.length));
    expect(shown.length).toBeLessThan(3);
    expect(text).toContain(`Not shown here (over 8000 characters): goals/G1.md`);
    expect(text.indexOf('# Project of')).toBe(0);
  });
});

describe('forgetting an answer', () => {
  test('removes the answer and the user\'s words from team.json, every file, every read and the history; the question stays as a record', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ close: [{ goal: 'G1', key: 'loss-acceptable', status: 'answered', answer: 'zebra-answer', quote: 'zebra-quote verbatim' }] });
    expect(read('goals/G1.md')).toContain('zebra-quote verbatim');
    const result = await run({ forget: [{ section: 'answers', id: 'A1' }], why: 'the user took it back' });
    expect(result.isError).toBeUndefined();
    const everything = [
      read('team.json'), read('PROJECT.md'), read('goals/G1.md'), read('project/memory.md'),
      ...(existsSync(join(folder(), 'HISTORY.md')) ? [read('HISTORY.md')] : []),
      String(result.text), String((await run({})).text), JSON.stringify(h.team()),
    ].join('\n');
    expect(everything).not.toContain('zebra');
    expect(h.team().project!.memory!.entries).toEqual([]);
    expect(h.team().project!.goalFiles!.G1.questions[0]).toMatchObject({ id: 'Q1', status: 'answered', forgotten: true });
    expect(h.team().project!.goalFiles!.G1.questions[0].answer).toBeUndefined();
    expect(read('goals/G1.md')).toContain('- Q1 [answered, forgotten 2026-12-17, high');
  });

  test('forgets only the linked copies: another goal\'s answer to a different question stays', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    await run({ close: [{ goal: 'G1', key: 'loss-acceptable', status: 'answered', answer: 'first-answer', quote: 'first-quote' }, { goal: 'G1', key: 'scale', status: 'answered', answer: 'second-answer', quote: 'second-quote' }] });
    await run({ forget: [{ section: 'answers', id: 'A1' }] });
    const text = read('goals/G1.md') + read('project/memory.md');
    expect(text).not.toContain('first-');
    expect(text).toContain('second-answer');
    expect(text).toContain('second-quote');
  });
});

describe('forgetting one of two identical answers', () => {
  const both = async () => {
    h = harness(['p1'], [member('p1')]);
    await run({ add: [{ kind: 'goal', text: 'One' }, { kind: 'goal', text: 'Two' }] });
    for (const goal of ['G1', 'G2']) {
      await run({ ask: [{ goal, key: 'scale', text: 'How many users?', proposed: 'a few', cost: 'med' }] });
      await run({ close: [{ goal, key: 'scale', status: 'answered', answer: '1000 users', quote: 'about a thousand', scope: 'goal' }] });
    }
  };

  test('only the goal whose entry is forgotten loses its answer and quote, and its file shows no answer line and no "undefined"', async () => {
    await both();
    expect(h.team().project!.memory!.entries.map(e => [e.id, e.links])).toEqual([['A1', ['G1/Q1']], ['A2', ['G2/Q1']]]);
    await run({ forget: [{ section: 'answers', id: 'A1' }] });
    const g1 = read('goals/G1.md');
    const g2 = read('goals/G2.md');
    expect(g1).toContain('- Q1 [answered, forgotten 2026-12-17, med] scale: How many users? (proposed: a few)');
    expect(g1).not.toMatch(/undefined|Answer:|a thousand|1000/);
    expect(g2).toContain('  Answer: 1000 users - the user: "about a thousand"');
    expect(h.team().project!.goalFiles!.G1.questions[0]).toMatchObject({ forgotten: true, status: 'answered' });
    expect(h.team().project!.goalFiles!.G2.questions[0]).toMatchObject({ answer: '1000 users', quote: 'about a thousand' });
    expect(h.team().project!.goalFiles!.G2.questions[0].forgotten).toBeUndefined();
    expect(read('project/memory.md')).toContain('A2');
    expect(read('project/memory.md')).not.toContain('A1 ');
    await run({ forget: [{ section: 'answers', id: 'A2' }] });
    expect(read('goals/G2.md') + read('project/memory.md') + read('team.json')).not.toMatch(/1000 users|about a thousand/);
  });

  test('two questions of one goal with the same answer text share one entry, and forgetting it forgets both', async () => {
    h = harness(['p1'], [member('p1')]);
    await run({ add: [{ kind: 'goal', text: 'One' }] });
    await run({ ask: [{ goal: 'G1', key: 'other', text: 'First thing?', proposed: 'x', cost: 'low' }, { goal: 'G1', key: 'other', text: 'Second thing?', proposed: 'x', cost: 'low' }] });
    await run({ close: [{ goal: 'G1', key: 'Q1', status: 'answered', answer: 'same text', quote: 'q one' }, { goal: 'G1', key: 'Q2', status: 'answered', answer: 'same text', quote: 'q two' }] });
    expect(h.team().project!.memory!.entries).toHaveLength(1);
    await run({ forget: [{ section: 'answers', id: 'A1' }] });
    expect(read('goals/G1.md') + read('team.json')).not.toMatch(/same text|q one|q two/);
  });
});

describe('a goal marked done', () => {
  test('stays in PROJECT.md (apart) and the record, and HISTORY.md says when it was marked done and reopened', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    const done = await run({ change: [{ id: 'G1', status: 'done' }], why: 'shipped' });
    expect(done.text).toContain('Project updated: G1 marked done. ');
    expect(h.team().project!.goals[0]).toMatchObject({ id: 'G1', status: 'done', doneAt: clock.toISOString() });
    expect(read('PROJECT.md')).toMatch(/## Goals\n\nNo active goals\.\n\n### Done\n\n- \*\*G1\*\* Fast pages \(done 2026-12-17\)/);
    expect(read('HISTORY.md')).toMatch(/- 2026-12-17 \d\d:\d\d goal G1 marked done \(shipped\)\n$/);
    await run({ change: [{ id: 'G1', status: 'done' }] });
    expect(read('HISTORY.md').match(/marked done/g)).toHaveLength(1);
    await run({ change: [{ id: 'G1', status: 'active' }] });
    expect(read('HISTORY.md')).toMatch(/goal G1 reopened\n$/);
    expect(h.team().project!.goals[0].status).toBeUndefined();
  });
});

describe('two writers of one team', () => {
  test('a project_update that finds the team held by someone else changes nothing and says to try again; after that it goes through', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    const lock = join(folder(), 'update.lock');
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const other = new (h.store.constructor as typeof TeamStore)(join(h.root, 'teams'), undefined, { lockWaitMs: 20, sleep: () => undefined });
    const tool = projectUpdateTool(other, undefined, () => clock);
    const agent = hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
    const call = (input: Record<string, unknown>) => tool.execute(tool.input.parse(input), { agent, paseo: h.paseo.api, signal: new AbortController().signal });
    const before = JSON.stringify(h.team());
    expect(await call({ goal: { id: 'G1', spec: 'second writer', version: 2 } })).toMatchObject({ isError: true, text: expect.stringContaining('Not changed: Team guess is being changed by something else right now') });
    expect(JSON.stringify(h.team())).toBe(before);
    rmSync(lock);
    expect((await call({ goal: { id: 'G1', spec: 'second writer', version: 2 } })).isError).toBeUndefined();
    // The version is checked against the record the lock protects: the first writer's v1 is seen, so a v1 again is refused.
    expect(await run({ goal: { id: 'G1', spec: 'late', version: 2 } })).toMatchObject({ isError: true, text: expect.stringContaining('the version must be 3') });
  });
});

describe('what the tool refuses', () => {
  test('a rejected spec version says the current version and hash, nothing changes, and one retry works', async () => {
    h = harness(['p1'], [member('p1')]);
    await first();
    const before = JSON.stringify(h.team());
    const refused = await run({ goal: { id: 'G1', spec: 'new text', version: 1 } });
    expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(/Not changed: goal G1: the version must be 2 \(the spec is at v1, hash [0-9a-f]{8}\)/) });
    expect(JSON.stringify(h.team())).toBe(before);
    expect((await run({ goal: { id: 'G1', spec: 'new text', version: 2 } })).isError).toBeUndefined();
  });

  test('a context beyond the advised size is accepted and the answer says so', async () => {
    h = harness(['p1'], [member('p1')]);
    const result = await run({ context: 'x'.repeat(3500) });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('The context is 3500 characters; about 3000 is advised.');
  });

  test('the schema takes only the fixed keys and statuses', () => {
    h = harness(['p1'], [member('p1')]);
    const tool = projectUpdateTool(h.store);
    expect(() => tool.input.parse({ ask: [{ goal: 'G1', key: 'color', text: 'x', proposed: 'y', cost: 'low' }] })).toThrow();
    expect(() => tool.input.parse({ close: [{ goal: 'G1', key: 'scale', status: 'done' }] })).toThrow();
    expect(() => tool.input.parse({ note: [{ section: 'diary', text: 'x', scope: 'project' }] })).toThrow();
  });
});

describe('applyProjectUpdate stays what it was for the old fields', () => {
  test('an update with only the old fields never touches the goal state', () => {
    const project = emptyProject();
    applyProjectUpdate(project, { context: 'x', add: [{ kind: 'goal', text: 'g' }] } as ProjectUpdate, '2026-12-17T10:00:00Z');
    expect(Object.keys(project).sort()).toEqual(['changes', 'context', 'goals', 'outcomes', 'updatedAt']);
  });
});
