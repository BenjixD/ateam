// The goal side of the project: specs, the question queue, the memory, and every gate that counts records.
import { describe, expect, test } from 'vitest';
import { AnswerKnown, applyProjectUpdate, emptyProject, LIMITS, projectSummary, projectText, specHash, tickRead, usesFiles } from '../../server/model';
import type { Project, Team } from '../../server/model';
import { checkBrief, teamText } from '../../server/team/briefCheck';
import type { ProjectUpdate } from '../../server/model';

const AT = '2026-12-17T10:00:00Z';

const withGoals = (n = 1): Project => {
  const project = emptyProject();
  applyProjectUpdate(project, { add: Array.from({ length: n }, (_, i) => ({ kind: 'goal' as const, text: `Goal ${i + 1}` })) }, AT);
  return project;
};
const up = (project: Project, update: ProjectUpdate) => applyProjectUpdate(project, update, AT);
const ask = (key: string, extra: Record<string, unknown> = {}, goal = 'G1') => ({ goal, key: key as never, text: `Question about ${key}?`, proposed: 'yes', cost: 'med' as const, ...extra });

const SPEC = 'Spec G1 v1 (proposed)\nDirective: "Make it fast". Why: speed -> happy users. Outcome: pages load in a second. Signal: the p95 number on the dashboard.\nCriteria (at most 7): C1 [signal; approved] p95 under 1s; how: dashboard';

describe('the spec of a goal', () => {
  test('is set with version 1, replaced with the next version, and logged one line per version', () => {
    const project = withGoals();
    expect(up(project, { goal: { id: 'G1', spec: SPEC, version: 1 }, why: 'first draft' })).toContain('G1 spec v1');
    up(project, { goal: { id: 'g1', spec: `${SPEC}\nmore`, version: 2 }, why: 'the user edited the signal' });
    expect(project.goalFiles!.G1.spec).toMatchObject({ version: 2, text: `${SPEC}\nmore` });
    expect(project.goalFiles!.G1.spec!.log).toEqual(['v1 (2026-12-17): first draft', 'v2 (2026-12-17): the user edited the signal']);
  });

  test('a version that is not the next is refused, and the error says the current version and the spec hash so one retry works', () => {
    const project = withGoals();
    up(project, { goal: { id: 'G1', spec: SPEC, version: 1 } });
    expect(() => up(project, { goal: { id: 'G1', spec: 'x', version: 1 } })).toThrow(`the version must be 2 (the spec is at v1, hash ${specHash(SPEC)})`);
    expect(() => up(project, { goal: { id: 'G1', spec: 'x', version: 5 } })).toThrow('must be 2');
    expect(() => up(withGoals(), { goal: { id: 'G1', spec: 'x', version: 2 } })).toThrow('must be 1 (the spec is at v0, none yet)');
    up(project, { goal: { id: 'G1', spec: 'x', version: 2 } });
    expect(project.goalFiles!.G1.spec!.version).toBe(2);
  });

  test('at most 4,000 characters and 7 criteria; a goal that does not exist is refused', () => {
    const project = withGoals();
    expect(() => up(project, { goal: { id: 'G1', spec: 'x'.repeat(4001), version: 1 } })).toThrow('at most 4000 characters');
    const eight = Array.from({ length: 8 }, (_, i) => `C${i + 1} [signal; draft] criterion ${i + 1}`).join('\n');
    expect(() => up(project, { goal: { id: 'G1', spec: eight, version: 1 } })).toThrow('at most 7 criteria (it has 8)');
    expect(() => up(project, { goal: { id: 'G1', spec: eight.split('\n').slice(0, 7).join('\n'), version: 1 } })).not.toThrow();
    expect(() => up(project, { goal: { id: 'G9', spec: 'x', version: 1 } })).toThrow('no goal G9');
  });

  test('"new" names the goal added in the same call, so a goal, its spec and its questions go in one call', () => {
    const project = emptyProject();
    up(project, { add: [{ kind: 'goal', text: 'Fast pages' }], goal: { id: 'new', spec: SPEC, version: 1 }, ask: [ask('scale', {}, 'new')] });
    expect(project.goalFiles!.G1.spec!.version).toBe(1);
    expect(project.goalFiles!.G1.questions[0]).toMatchObject({ id: 'Q1', key: 'scale', status: 'open' });
    expect(() => up(withGoals(), { ask: [ask('scale', {}, 'new')] })).toThrow('"new" names the goal added in the same call');
  });

  test('removing a goal removes its spec and queue and keeps the answers in the memory', () => {
    const project = withGoals(2);
    up(project, { goal: { id: 'G1', spec: SPEC, version: 1 }, ask: [ask('scale')] });
    up(project, { asked: [{ goal: 'G1', key: 'scale' }] });
    up(project, { close: [{ goal: 'G1', key: 'scale', status: 'answered', answer: 'thousands', quote: 'about a thousand users' }] });
    up(project, { remove: ['G1'] });
    expect(project.goalFiles!.G1).toBeUndefined();
    expect(project.memory!.entries).toHaveLength(1);
  });
});

describe('the question queue', () => {
  test('a question is a record with its key, cost, proposed answer and the step that needs it', () => {
    const project = withGoals();
    up(project, { ask: [ask('loss-acceptable', { cost: 'high', needAt: 'T-3 the schema' })] });
    expect(project.goalFiles!.G1.questions).toEqual([{ id: 'Q1', key: 'loss-acceptable', qid: 'loss-acceptable', text: 'Question about loss-acceptable?', proposed: 'yes', cost: 'high', needAt: 'T-3 the schema', status: 'open', createdAt: AT }]);
  });

  test('the key is from the fixed vocabulary; anything else is "other", told apart by its text', () => {
    const project = withGoals();
    expect(() => up(project, { ask: [ask('color')] })).toThrow('the key must be one of');
    up(project, { ask: [ask('other', { text: 'Dark mode?' }), ask('other', { text: 'Which locale?' })] });
    expect(project.goalFiles!.G1.questions.map(q => q.qid)).toEqual(['other:dark mode', 'other:which locale']);
    expect(() => up(project, { ask: [ask('other', { text: 'dark   MODE?' })] })).toThrow('never asked twice');
  });

  test('a key is never asked twice in a goal, whatever became of the first', () => {
    const project = withGoals(2);
    up(project, { ask: [ask('scale')] });
    expect(() => up(project, { ask: [ask('scale')] })).toThrow('Q1 is that question already (open); a question is never asked twice');
    up(project, { close: [{ goal: 'G1', key: 'scale', status: 'dropped' }] });
    expect(() => up(project, { ask: [ask('scale')] })).toThrow('already (dropped)');
    up(project, { ask: [ask('scale', {}, 'G2')] });
  });

  test('at most 5 open per goal and 12 records', () => {
    const project = withGoals();
    up(project, { ask: Array.from({ length: 5 }, (_, i) => ask('other', { text: `Open question ${i}?` })) });
    expect(() => up(project, { ask: [ask('other', { text: 'One more?' })] })).toThrow('5 questions are open already');
    for (let i = 0; i < 5; i++) up(project, { close: [{ goal: 'G1', key: `Q${i + 1}`, status: 'dropped' }] });
    up(project, { ask: Array.from({ length: 5 }, (_, i) => ask('other', { text: `Second round ${i}?` })) });
    for (let i = 6; i <= 10; i++) up(project, { close: [{ goal: 'G1', key: `Q${i}`, status: 'dropped' }] });
    up(project, { ask: [ask('other', { text: 'Eleventh?' }), ask('other', { text: 'Twelfth?' })] });
    expect(() => up(project, { ask: [ask('other', { text: 'Thirteenth?' })] })).toThrow('the queue has 12 records');
  });

  test('the proposed answer and the text are required, and cost is high, med or low', () => {
    const project = withGoals();
    expect(() => up(project, { ask: [ask('scale', { proposed: ' ' })] })).toThrow('proposed answer: give some text');
    expect(() => up(project, { ask: [ask('scale', { cost: 'huge' })] })).toThrow('cost is high, med or low');
    expect(() => up(project, { ask: [ask('scale', { text: 'q'.repeat(301) })] })).toThrow('at most 300 characters');
  });
});

describe('asking', () => {
  const queued = (n: number, cost: 'high' | 'med' | 'low' = 'med'): Project => {
    const project = withGoals(2);
    up(project, { ask: Array.from({ length: n }, (_, i) => ask('other', { text: `Question ${i}?`, cost })) });
    return project;
  };

  test('at most 3 questions are marked asked in one call; the rest stay queued', () => {
    const project = queued(5);
    expect(() => up(project, { asked: [1, 2, 3, 4].map(i => ({ goal: 'G1', key: `Q${i}` })) })).toThrow('at most 3 questions in one message');
    up(project, { asked: [1, 2, 3].map(i => ({ goal: 'G1', key: `Q${i}` })) });
    expect(project.goalFiles!.G1.questions.map(q => q.status)).toEqual(['asked', 'asked', 'asked', 'open', 'open']);
    expect(project.goalFiles!.G1.questions[0]).toMatchObject({ askedAt: AT, askedRead: 0 });
  });

  test('an "other" key that matches several questions is refused until it is named by its id; a closed or asked one cannot be asked again', () => {
    const project = queued(2);
    expect(() => up(project, { asked: [{ goal: 'G1', key: 'other' }] })).toThrow('2 "other" questions (Q1, Q2): name one by its id');
    up(project, { asked: [{ goal: 'G1', key: 'q2' }] });
    expect(() => up(project, { asked: [{ goal: 'G1', key: 'Q2' }] })).toThrow('it is asked, not open');
    expect(() => up(project, { asked: [{ goal: 'G1', key: 'scale' }] })).toThrow('no question scale');
  });

  test('at most 7 questions are asked over the life of a goal', () => {
    const project = withGoals();
    for (let round = 0; round < 3; round++) {
      up(project, { ask: Array.from({ length: 3 }, (_, i) => ask('other', { text: `Round ${round} question ${i}?` })) });
      const ids = project.goalFiles!.G1.questions.filter(q => q.status === 'open').map(q => q.id);
      if (round < 2) {
        up(project, { asked: ids.map(key => ({ goal: 'G1', key })) });
        up(project, { close: ids.map(key => ({ goal: 'G1', key, status: 'assumed' as const })) });
        for (let i = 0; i < 4; i++) tickRead(project, AT);
      } else {
        expect(() => up(structuredClone(project), { asked: ids.slice(0, 2).map(key => ({ goal: 'G1', key })) })).toThrow('7 questions asked over the life of a goal');
        expect(() => up(project, { asked: [{ goal: 'G1', key: ids[0] }] })).not.toThrow();
      }
    }
  });

  test('8 asked and unanswered project-wide is the most, a high-cost question excepted', () => {
    const project = withGoals(3);
    for (const goal of ['G1', 'G2', 'G3']) up(project, { ask: Array.from({ length: 3 }, (_, i) => ask('other', { text: `${goal} question ${i}?` }, goal)) });
    up(project, { ask: [ask('other', { text: 'The fork?', cost: 'high' }, 'G3')] });
    for (const goal of ['G1', 'G2']) for (const q of project.goalFiles![goal].questions) { q.status = 'asked'; q.askedAt = AT; q.askedRead = 0; }
    up(project, { asked: ['Q1', 'Q2'].map(key => ({ goal: 'G3', key })) });
    expect(Object.values(project.goalFiles!).flatMap(f => f.questions).filter(q => q.status === 'asked')).toHaveLength(8);
    expect(() => up(project, { asked: [{ goal: 'G3', key: 'Q3' }] })).toThrow('8 questions wait for an answer already');
    up(project, { asked: [{ goal: 'G3', key: 'Q4' }] });
    expect(project.goalFiles!.G3.questions[3].status).toBe('asked');
  });

  test('3 messages with questions in 10 turns is the most', () => {
    const project = withGoals();
    up(project, { ask: Array.from({ length: 5 }, (_, i) => ask('other', { text: `Rolling ${i}?` })) });
    for (let i = 1; i <= 3; i++) {
      up(project, { asked: [{ goal: 'G1', key: `Q${i}` }] });
      for (const q of project.goalFiles!.G1.questions) if (q.status === 'asked') q.status = 'answered';
      tickRead(project, AT);
    }
    expect(() => up(project, { asked: [{ goal: 'G1', key: 'Q4' }] })).toThrow('3 messages with questions in the last 10 turns');
    for (let i = 0; i < 8; i++) tickRead(project, AT);
    up(project, { asked: [{ goal: 'G1', key: 'Q4' }] });
  });
});

describe('the turn clock and auto-assume', () => {
  test('a question asked and not closed after two further reads becomes assumed, by the plugin, with its proposed answer standing', () => {
    const project = withGoals();
    up(project, { ask: [ask('merge-without-me', { proposed: 'yes, after both reviewers' })] });
    up(project, { asked: [{ goal: 'G1', key: 'merge-without-me' }] });
    expect(tickRead(project, AT)).toEqual([]);
    const done = tickRead(project, '2026-12-18T09:00:00Z');
    expect(done).toEqual(['G1 Q1 (merge-without-me) assumed: not answered in 2 turns, so "yes, after both reviewers" stands']);
    expect(project.goalFiles!.G1.questions[0]).toMatchObject({ status: 'assumed', auto: true, closedAt: '2026-12-18T09:00:00Z' });
    expect(tickRead(project, AT)).toEqual([]);
  });

  test('an answered question is not assumed; a queued one that was never asked is not either', () => {
    const project = withGoals();
    up(project, { ask: [ask('scale'), ask('who-are-users')] });
    up(project, { asked: [{ goal: 'G1', key: 'scale' }] });
    up(project, { close: [{ goal: 'G1', key: 'scale', status: 'answered', answer: '1k', quote: 'a thousand' }] });
    for (let i = 0; i < 5; i++) tickRead(project, AT);
    expect(project.goalFiles!.G1.questions.map(q => q.status)).toEqual(['answered', 'open']);
  });

  test('a project that never used specs, questions or memory has no clock', () => {
    const project = withGoals();
    expect(usesFiles(project)).toBe(false);
    expect(tickRead(project, AT)).toEqual([]);
    expect(project.reads).toBeUndefined();
  });
});

describe('answers and the memory', () => {
  const answered = (): Project => {
    const project = withGoals(2);
    up(project, { ask: [ask('loss-acceptable', { cost: 'high' })] });
    up(project, { asked: [{ goal: 'G1', key: 'loss-acceptable' }] });
    up(project, { close: [{ goal: 'G1', key: 'loss-acceptable', status: 'answered', answer: 'no loss at all', quote: 'we can never lose an event' }] });
    return project;
  };

  test('an answer needs the answer and the user\'s own words, and goes to the memory with its question, goal and date', () => {
    const project = withGoals();
    up(project, { ask: [ask('scale')] });
    expect(() => up(project, { close: [{ goal: 'G1', key: 'scale', status: 'answered', answer: '1k' }] })).toThrow('quote (the user\'s own words): give some text');
    expect(() => up(project, { close: [{ goal: 'G1', key: 'scale', status: 'answered', quote: 'a thousand' }] })).toThrow('answer: give some text');
    up(project, { close: [{ goal: 'G1', key: 'scale', status: 'answered', answer: '1k', quote: 'a thousand' }] });
    expect(project.memory!.entries).toEqual([{ id: 'A1', section: 'answers', text: '1k', quote: 'a thousand', goal: 'G1', key: 'scale', qid: 'scale', question: 'Question about scale?', links: ['G1/Q1'], scope: 'project', at: AT, usedGoal: 1 }]);
    expect(() => up(project, { close: [{ goal: 'G1', key: 'scale', status: 'dropped' }] })).toThrow('answered already');
  });

  test('assumed and dropped add nothing to the memory', () => {
    const project = withGoals();
    up(project, { ask: [ask('scale'), ask('who-are-users')] });
    up(project, { close: [{ goal: 'G1', key: 'scale', status: 'assumed' }, { goal: 'G1', key: 'who-are-users', status: 'dropped' }] });
    expect(project.memory).toBeUndefined();
  });

  test('a question the memory already answers is refused with the answer in the error, in any goal; "other" is told by its text', () => {
    const project = answered();
    const error = (() => { try { up(project, { ask: [ask('loss-acceptable', {}, 'G2')] }); } catch (e) { return e as Error; } })();
    expect(error).toBeInstanceOf(AnswerKnown);
    expect(error!.message).toContain('already answered (A1, G1, 2026-12-17): "no loss at all" (the user: "we can never lose an event")');
    up(project, { ask: [ask('other', { text: 'Dark mode?' })] });
    up(project, { close: [{ goal: 'G1', key: 'Q2', status: 'answered', answer: 'yes', quote: 'dark please' }] });
    expect(() => up(project, { ask: [ask('other', { text: 'dark mode' }, 'G2')] })).toThrow('already answered (A2');
    up(project, { ask: [ask('other', { text: 'Another thing?' }, 'G2')] });
  });

  test('an answer given for one goal only does not answer the same question for another goal', () => {
    const project = withGoals(2);
    up(project, { ask: [ask('goal-priority')] });
    up(project, { close: [{ goal: 'G1', key: 'goal-priority', status: 'answered', answer: 'speed over cost', quote: 'speed first', scope: 'goal' }] });
    up(project, { ask: [ask('goal-priority', {}, 'G2')] });
    expect(() => up(project, { ask: [ask('goal-priority', { text: 'again' }, 'G1')] })).toThrow('already answered (A1, G1');
  });

  test('an answer unused for 5 goals is no longer a fact: it can be asked again, and it is out of the always-read set', () => {
    const project = answered();
    applyProjectUpdate(project, { add: Array.from({ length: 5 }, (_, i) => ({ kind: 'goal' as const, text: `Later ${i}` })) }, AT);
    up(project, { ask: [ask('loss-acceptable', {}, 'G5')] });
    expect(project.goalFiles!.G5.questions[0].key).toBe('loss-acceptable');
  });

  test('notes: the quote is required except in the glossary; goal scope names its goal; the same note again changes nothing', () => {
    const project = withGoals();
    expect(() => up(project, { note: [{ section: 'preferences', text: 'Never ask about naming', scope: 'project' }] })).toThrow('quote (the user\'s own words): give some text');
    expect(() => up(project, { note: [{ section: 'lessons', text: 'Wrong default', quote: 'no, 5', scope: 'goal' }] })).toThrow('a goal-scoped note names its goal');
    expect(up(project, { note: [{ section: 'preferences', text: 'Never ask about naming', quote: 'stop asking me about names', scope: 'project' }, { section: 'glossary', text: 'pane = an iTerm tab', scope: 'project' }, { section: 'lessons', text: 'Default to 5 tries', quote: 'no, 5', goal: 'G1', scope: 'goal' }] }))
      .toEqual(['noted P1', 'noted W1', 'noted L1']);
    expect(up(project, { note: [{ section: 'preferences', text: 'never ask about NAMING', quote: 'again', scope: 'project' }] })).toEqual(['P1 already noted']);
    expect(project.memory!.entries.map(e => e.id)).toEqual(['P1', 'W1', 'L1']);
  });

  test('caps: a text is at most 200 or 300 characters; preferences, lessons and the glossary refuse at their limit until one is forgotten; answers drop the oldest', () => {
    const project = withGoals();
    expect(() => up(project, { note: [{ section: 'preferences', text: 'p'.repeat(201), quote: 'q', scope: 'project' }] })).toThrow('at most 200 characters');
    for (let i = 0; i < LIMITS.entries.preferences; i++) up(project, { note: [{ section: 'preferences', text: `Rule ${i}`, quote: 'q', scope: 'project' }] });
    expect(() => up(project, { note: [{ section: 'preferences', text: 'One too many', quote: 'q', scope: 'project' }] })).toThrow('20 entries is the most; forget one first');
    up(project, { forget: [{ section: 'preferences', id: 'p3' }] });
    up(project, { note: [{ section: 'preferences', text: 'One too many', quote: 'q', scope: 'project' }] });
    expect(project.memory!.entries.some(e => e.id === 'P3')).toBe(false);
    expect(project.memory!.entries.find(e => e.text === 'One too many')!.id).toBe('P21');
    expect(() => up(project, { forget: [{ section: 'preferences', id: 'P99' }] })).toThrow('no such entry');

    for (let i = 0; i < LIMITS.entries.answers; i++) up(project, { note: [{ section: 'answers', text: `Answer ${i}`, quote: 'q', scope: 'project' }] });
    const did = up(project, { note: [{ section: 'answers', text: 'Answer new', quote: 'q', scope: 'project' }] });
    expect(did).toEqual(['dropped the oldest answer A1', 'noted A41']);
    expect(project.memory!.entries.filter(e => e.section === 'answers')).toHaveLength(40);
  });
});

describe('what briefs read', () => {
  test('the outcome and the signal of a goal\'s spec are in the project text and under its line in the summary; a goal without a spec is as before', () => {
    const project = withGoals(2);
    up(project, { goal: { id: 'G1', spec: SPEC, version: 1 } });
    expect(projectText(project)).toContain('pages load in a second.');
    expect(projectText(project)).toContain('the p95 number on the dashboard.');
    expect(projectSummary(project)).toBe('Goals:\n- G1 Goal 1\n  Signal: the p95 number on the dashboard.\n- G2 Goal 2');
    expect(projectSummary(withGoals(2))).toBe('Goals:\n- G1 Goal 1\n- G2 Goal 2');
  });

  test('a brief is related to the team through a word found only in the spec\'s outcome, or only in its signal', () => {
    const project = withGoals();
    up(project, { goal: { id: 'G1', spec: 'Directive: "x". Why: y. Outcome: zeppelin hangars open. Signal: quokka telemetry graph.\nCriteria (at most 7): C1 [signal; draft] z', version: 1 } });
    const reference = teamText({ id: 't', name: 'T', workspaceId: 'w', directory: '/', serverId: 's', createdAt: 'now', members: [], project } as Team);
    expect(checkBrief('Build the zeppelin hangars', reference)).toMatchObject({ related: true, shared: ['zeppelin', 'hangar'] });
    expect(checkBrief('Plot the quokka graph', reference)).toMatchObject({ related: true, shared: ['quokka', 'graph'] });
    expect(checkBrief('Bake a sourdough loaf tonight', reference)).toMatchObject({ related: false });
  });
});
