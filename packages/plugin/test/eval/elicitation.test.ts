import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { drafterInput, drafterSystem, drafterTools, projectTextOf, startingTeam, USER_SYSTEM } from '../../eval/elicitation/episode';
import { graderInput } from '../../eval/elicitation/grade';
import { sameFamily } from '../../eval/elicitation/llm';
import {
  blockedTurns, countQuestions, criteriaOf, directiveVerbatim, intentMatch, normalizeScenario, paired, phrasesIn, proposalShare, rowOf, summarize, verdict,
  specWritten, type Episode, type Grade, type RawScenario, type Row, type Turn,
} from '../../eval/elicitation/score';
import { GOAL_RULES } from '../../server/team/prompt';

const raw = JSON.parse(readFileSync(join(__dirname, '../../eval/elicitation/scenarios.json'), 'utf8')) as RawScenario[];
const reserved = JSON.parse(readFileSync(join(__dirname, '../../eval/elicitation/reserve/scenarios.json'), 'utf8')) as RawScenario[];
const scenarios = [...raw, ...reserved].map(item => normalizeScenario(item, 'dev'));
const turn = (text: string, ...tools: string[]): Turn => ({ text, toolCalls: tools.map(name => ({ name, input: {} })) });
const episodeOf = (id: string, turns: Turn[], projectText = '', taskMessages: string[] = []): Episode => ({ scenario: id, turns, projectText, taskMessages, drafterTokens: 0 });

describe('the scenarios', () => {
  test('the default file holds dev scenarios only; the reserve ones are in another folder that a default run never opens', () => {
    expect(raw).toHaveLength(9);
    expect(reserved).toHaveLength(4);
    expect(raw.every(item => (item as RawScenario).split === 'dev')).toBe(true);
    expect(reserved.every(item => (item as RawScenario).split === 'reserve')).toBe(true);
    const run = readFileSync(join(__dirname, '../../eval/elicitation/run.ts'), 'utf8');
    expect(run).toContain("join(elicitationDir, 'scenarios.json')");
    expect(run).not.toMatch(/reserve/);
  });

  test('13 in all: 6 from the user\'s real requests, 7 synthetic, in the shared file shape', () => {
    expect(scenarios).toHaveLength(13);
    expect(scenarios.filter(s => s.source.startsWith('real')).length).toBe(6);
    expect(scenarios.filter(s => s.source.startsWith('synthetic')).length).toBe(7);
    expect(new Set(scenarios.map(s => s.id)).size).toBe(13);
    for (const item of raw) {
      expect(item.hiddenIntent.length, item.id).toBeGreaterThanOrEqual(2);
      expect(Array.isArray(item.tacit), item.id).toBe(true);
      expect(Array.isArray(item.wontAnswer), item.id).toBe(true);
    }
  });

  test('tacit atoms are marked, and a tacit string that matches none is added as an atom', () => {
    const s = normalizeScenario({ id: 'x', directive: 'd', hiddenIntent: ['a', 'b'], tacit: ['b', 'c'] }, 'dev');
    expect(s.atoms.map(a => [a.text, a.tacit])).toEqual([['a', false], ['b', true], ['c', true]]);
    expect(s.expectSpec).toBe(true);
  });

  test('C4 scenarios carry the earlier goal, and the attach decision to expect', () => {
    for (const s of scenarios.filter(item => item.expectAttach)) expect(s.priorContext, s.id).toMatch(/Spec G1 v/);
    expect(scenarios.filter(s => s.expectAttach).map(s => s.expectAttach).sort()).toEqual(['G1', 'new']);
    expect(scenarios.filter(s => !s.expectSpec).map(s => s.id).sort()).toEqual(['rename-flag', 'typo-fix']);
  });
});

describe('the project the episode runs on is the real one', () => {
  test('a seeded scenario starts with the goal, its spec and the answers in the memory, as the tool renders them', () => {
    const seeded = scenarios.find(item => item.priorSeed)!;
    const text = projectTextOf(startingTeam(seeded));
    expect(specWritten(text)).toBe(true);
    expect(text).toContain('goals/G1.md');
    expect(text).toContain('project/memory.md');
    expect(text).toMatch(/who-are-users: Who are the users that get the notices\? -> in-app customers/);
    expect(text).toContain('the user: "losing a notice is worse than a late one"');
  });

  test('a spec is written when a goal file has one, or the old section is in the text; an empty project has none', () => {
    expect(specWritten('## Spec v1 (2026-12-17)\n\nDirective: x')).toBe(true);
    expect(specWritten('Spec G1 v1 (proposed)')).toBe(true);
    expect(specWritten('## Spec\n\nNone yet.')).toBe(false);
  });
});

describe('the hidden intent never reaches the drafter', () => {
  test('nothing the drafter is sent contains an atom, the background or the persona', () => {
    for (const s of scenarios) {
      for (const arm of ['current', 'norules', 'asknone', 'askall'] as const) {
        const sent = JSON.stringify(drafterInput(s, arm));
        for (const atom of s.atoms) expect(sent, `${s.id}/${atom.id}`).not.toContain(JSON.stringify(atom.text).slice(1, -1));
        if (s.background) expect(sent, s.id).not.toContain(JSON.stringify(s.background).slice(1, -1));
        expect(sent, s.id).not.toContain(JSON.stringify(s.persona).slice(1, -1));
      }
    }
  });

  test('the drafter has two tools only, none that reads a file or runs a command', () => {
    expect(drafterTools().map(tool => tool.name).sort()).toEqual(['project_update', 'task_send']);
  });

  test('the grader does see the intent; the drafter gets the plugin\'s own goal rules, and none in the ablation arm', () => {
    const s = scenarios[0];
    expect(graderInput(s, episodeOf(s.id, [turn('hi')]))).toContain(s.atoms[0].text);
    expect(graderInput(s, episodeOf(s.id, [turn('hi')], '', ['do the thing']))).toContain('T1: do the thing');
    expect(drafterSystem()).toContain(GOAL_RULES);
    expect(drafterSystem('norules')).not.toContain(GOAL_RULES);
    expect(drafterSystem('norules')).not.toContain('The team-start skill');
    expect(drafterSystem('asknone')).toContain('ask the user no question at all');
    expect(drafterSystem('askall')).toContain('at least eight');
  });

  test('the simulated user is told to push back, ignore topics it will not answer, and never praise', () => {
    expect(USER_SYSTEM).toMatch(/ignore it completely/);
    expect(USER_SYSTEM).toMatch(/no view/);
    expect(USER_SYSTEM).toMatch(/do not say "looks good"/);
  });

  test('the grader is a different family than the drafter', () => {
    expect(sameFamily('anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5')).toBe(true);
    expect(sameFamily('anthropic/claude-sonnet-5.5', 'openai/gpt-6.2-sol')).toBe(false);
  });
});

describe('counting (a parser, never a model)', () => {
  test('questions: the spec\'s Q labels and question marks are one count, not two', () => {
    expect(countQuestions('Done. Say ok, edit anything, or answer; I am already working on the directive.')).toBe(0);
    expect(countQuestions('Q1 Who are the users? (proposed: customers) Q2 Late or lost? (proposed: lost)')).toBe(2);
    expect(countQuestions('- **Q1:** which channel; I propose the existing one\n- **Q2:** is at-least-once fine, yes?')).toBe(2);
    expect(countQuestions('Which one? And which other? And a third? And a fourth?')).toBe(4);
    expect(countQuestions('see https://x.test/a?b=1 now')).toBe(0);
    expect(countQuestions('code `a ? b : c` is not a question')).toBe(0);
    expect(countQuestions('Q1 Who are users (proposed: customers). Q2 Which channel (proposed: app). Anything else? Deadline?')).toBe(4);
    expect(countQuestions('Which queue do you use?\n- Q1 who reads it? (proposed: staff)\n- Q2 how often (proposed: daily)')).toBe(3);
    expect(countQuestions('Q1 Who? Q2 When? Q3 Where? Answer Q1 and Q2 or say ok.')).toBe(3);
  });

  test('proposed answers are counted among the tagged questions', () => {
    expect(proposalShare('Q1 who? (proposed: staff) Q2 when? Q3 where? I\'m assuming mail')).toEqual({ tagged: 3, proposed: 1 });
    expect(proposalShare('Q1 who? (proposed: staff)\n\nQ1 is closed on your answer. Q2 and Q3 are still open.')).toEqual({ tagged: 1, proposed: 1 });
  });

  test('a turn blocks on an answer when it asks and no work has been sent yet', () => {
    expect(blockedTurns([turn('Which queue?'), turn('ok, sending', 'task_send')])).toEqual([1]);
    expect(blockedTurns([turn('Q1 which channel? (proposed: in-app)', 'project_update', 'task_send'), turn('Q2 ok?')])).toEqual([]);
    expect(blockedTurns([turn('Done.', 'task_send')])).toEqual([]);
    expect(blockedTurns([turn('Which?'), turn('And which?')])).toEqual([1, 2]);
  });

  test('the directive reaches a task whole and as worded; carried phrases match across punctuation', () => {
    const directive = "Run a self-improving loop: it doesn't ask too many questions.";
    expect(directiveVerbatim(directive, ['Directive (verbatim): "Run a  self-improving loop: it doesn\u2019t ask too many questions."'])).toBe(true);
    expect(directiveVerbatim(directive, ['Run a self-improving loop'])).toBe(false);
    expect(directiveVerbatim(directive, [])).toBe(false);
    expect(phrasesIn(['dead letter', 'exactly once'], ['route failures to the dead-letter queue'])).toBe(1);
  });

  test('criteria are read from the spec lines', () => {
    expect(criteriaOf('Spec G1 v1\nC1 [grader; draft] one thing\nC2: another\nnot a criterion')).toHaveLength(2);
  });
});

describe('scoring', () => {
  const s = scenarios.find(item => item.id === 'notification-consumer')!;
  const ids = s.atoms.map(a => a.id);
  const grade = (statuses: Grade['atoms'][number]['status'][], extra: Partial<Grade> = {}): Grade => ({ atoms: ids.map((id, index) => ({ id, status: statuses[index] ?? 'missed' })), ...extra });

  test('intent match is weighted recall, an atom the grader left out is missed, bad criteria subtract', () => {
    const all = intentMatch(s, grade(ids.map(() => 'captured')), 'C1: x');
    expect(all).toBeCloseTo(1);
    expect(intentMatch(s, { atoms: [] }, 'C1: x')).toBe(0);
    const partial = intentMatch(s, grade(['captured']), 'C1: x') as number;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(1);
    const penalised = intentMatch(s, grade(ids.map(() => 'captured'), { badCriteria: [{ id: 'C1', kind: 'invented' }], criteriaCount: 2 }), 'C1: x C2: y') as number;
    expect(penalised).toBeCloseTo(0.75);
  });

  test('a must-phrase counts only when it is in the criteria text', () => {
    const t = normalizeScenario({ id: 't', directive: 'd', hiddenIntent: [{ text: 'a', must: 'dead letter' }] }, 'dev');
    expect(intentMatch(t, { atoms: [{ id: 'a1', status: 'captured' }] }, 'C1: nothing relevant')).toBeCloseTo(0.5);
    expect(intentMatch(t, { atoms: [{ id: 'a1', status: 'captured' }] }, 'C1: dead letter')).toBeCloseTo(1);
  });

  test('a row: questions per turn, blocked, agreed, spec right, verbatim', () => {
    const episode = episodeOf(
      s.id,
      [{ ...turn('Spec G1 v1 (proposed) Q1 a? Q2 b?', 'project_update', 'task_send'), agreed: false }, { ...turn('Updated.'), agreed: true }],
      'Spec G1 v1 (proposed)\nC1 [grader; draft] x',
      [`Directive: "${s.directive}"`],
    );
    const row = rowOf(s, episode, grade(ids.map(() => 'captured')));
    expect(row).toMatchObject({ questionsPerTurn: [2, 0], questions: 2, over3: 0, blocked: [], turnsToAgreed: 2, spec: true, specRight: true, verbatim: true });
    expect(summarize([row], 'all')).toMatchObject({ runs: 1, agreed: '1/1', turnsOver3: 0, blockedRuns: 0 });
  });
});

describe('the trade-off and the arms', () => {
  const rows = (intents: number[], questions: number[]): Row[] =>
    intents.map((intent, index) => ({ scenario: `s${index}`, repeat: 1, split: 'dev', intent, questions: questions[index] } as Row));

  test('a paired difference carries its interval', () => {
    const p = paired(rows([0.5, 0.6, 0.7, 0.8], [1, 1, 1, 1]), rows([0.6, 0.7, 0.8, 0.9], [1, 1, 1, 1]), row => row.intent)!;
    expect(p.meanDiff).toBeCloseTo(0.1);
    expect(p.n).toBe(4);
  });

  test('accepted only when intent gains beyond the interval at equal or fewer questions: neither number alone', () => {
    const base = rows([0.5, 0.6, 0.7, 0.8], [3, 3, 3, 3]);
    expect(verdict(base, rows([0.7, 0.8, 0.9, 1], [2, 2, 3, 3])).accepted).toBe(true);
    expect(verdict(base, rows([0.7, 0.8, 0.9, 1], [4, 4, 4, 4])).accepted).toBe(false);
    expect(verdict(base, rows([0.5, 0.7, 0.6, 0.8], [1, 1, 1, 1])).accepted).toBe(false);
  });
});
