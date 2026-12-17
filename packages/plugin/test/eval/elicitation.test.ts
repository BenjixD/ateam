import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { drafterInput, drafterSystem } from '../../eval/elicitation/episode';
import { graderInput } from '../../eval/elicitation/grade';
import { sameFamily } from '../../eval/elicitation/llm';
import { blockedTurns, countQuestions, directiveVerbatim, intentMatch, rowOf, summarize, tableRow, type Episode, type Scenario, type Turn } from '../../eval/elicitation/score';
import { GOAL_RULES } from '../../server/team/prompt';

const scenarios = JSON.parse(readFileSync(join(__dirname, '../../eval/elicitation/scenarios.json'), 'utf8')) as Scenario[];
const turn = (text: string, ...tools: string[]): Turn => ({ text, toolCalls: tools.map(name => ({ name, input: {} })) });

describe('the scenarios', () => {
  test('12 of them: 6 from the user\'s real requests, 6 synthetic, a third held out', () => {
    expect(scenarios).toHaveLength(12);
    expect(scenarios.filter(s => s.source.startsWith('real')).length).toBe(6);
    expect(scenarios.filter(s => s.source.startsWith('synthetic')).length).toBe(6);
    expect(scenarios.filter(s => s.split === 'heldout')).toHaveLength(4);
    expect(new Set(scenarios.map(s => s.id)).size).toBe(12);
  });

  test('each has facets with unique ids, and C4 ones carry the earlier goal and what the right decision is', () => {
    for (const s of scenarios) {
      expect(s.hidden.facets.length, s.id).toBeGreaterThanOrEqual(2);
      expect(new Set(s.hidden.facets.map(f => f.id)).size, s.id).toBe(s.hidden.facets.length);
      if (s.expectAttach) {
        expect(s.projectContext, s.id).toMatch(/Spec G1 v/);
        expect(s.history?.length, s.id).toBeGreaterThan(0);
      }
    }
    expect(scenarios.filter(s => s.expectAttach).map(s => s.expectAttach).sort()).toEqual(['G1', 'new']);
    expect(scenarios.filter(s => !s.expectSpec).map(s => s.id)).toEqual(['typo-fix']);
  });
});

describe('the hidden intent never reaches the drafter', () => {
  test('nothing the drafter is sent contains the intent or a facet', () => {
    for (const s of scenarios) {
      const sent = JSON.stringify(drafterInput(s));
      expect(sent, s.id).not.toContain(JSON.stringify(s.hidden.intent).slice(1, -1));
      for (const facet of s.hidden.facets) expect(sent, `${s.id}/${facet.id}`).not.toContain(JSON.stringify(facet.text).slice(1, -1));
      expect(sent, s.id).not.toContain(s.persona);
    }
  });

  test('the grader does see it, and the drafter does get the plugin\'s own goal rules', () => {
    const s = scenarios[0];
    const episode: Episode = { scenario: s.id, turns: [turn('hi')], context: '', taskMessages: [] };
    expect(graderInput(s, episode)).toContain(s.hidden.intent);
    expect(drafterSystem()).toContain(GOAL_RULES);
    expect(drafterSystem()).toContain('Start a team');
  });

  test('the grader is a different family than the drafter', () => {
    expect(sameFamily('anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5')).toBe(true);
    expect(sameFamily('anthropic/claude-sonnet-5.5', 'openai/gpt-6.2-sol')).toBe(false);
  });
});

describe('counting', () => {
  test('questions: the spec\'s Q labels and question marks are one count, not two', () => {
    expect(countQuestions('Done. Say ok, edit anything, or answer; I am already working on the directive.')).toBe(0);
    expect(countQuestions('Q1 Who are the users? (proposed: customers) Q2 Late or lost? (proposed: lost)')).toBe(2);
    expect(countQuestions('- **Q1:** which channel; I propose the existing one\n- **Q2:** is at-least-once fine, yes?')).toBe(2);
    expect(countQuestions('Which one? And which other? And a third? And a fourth?')).toBe(4);
    expect(countQuestions('see https://x.test/a?b=1 now')).toBe(0);
  });

  test('a turn blocks on an answer when it asks and no work has been sent yet', () => {
    expect(blockedTurns([turn('Which queue?'), turn('ok, sending', 'task_send')])).toEqual([1]);
    expect(blockedTurns([turn('Q1 which channel? (proposed: in-app)', 'project_update', 'task_send'), turn('Q2 ok?')])).toEqual([]);
    expect(blockedTurns([turn('Done.', 'task_send')])).toEqual([]);
    expect(blockedTurns([turn('Which?'), turn('And which?')])).toEqual([1, 2]);
  });

  test('the directive reaches a task whole and as worded', () => {
    const directive = "Run a self-improving loop: it doesn't ask too many questions.";
    expect(directiveVerbatim(directive, ['Directive (verbatim): "Run a  self-improving loop: it doesn\u2019t ask too many questions."'])).toBe(true);
    expect(directiveVerbatim(directive, ['Run a self-improving loop'])).toBe(false);
    expect(directiveVerbatim(directive, [])).toBe(false);
  });
});

describe('scoring', () => {
  const s = scenarios.find(item => item.id === 'notification-consumer')!;
  const grade = { facets: [{ id: 'idempotent', status: 'captured' as const }, { id: 'retry-dlq', status: 'partial' as const }, { id: 'mute', status: 'missed' as const }] };

  test('intent match counts captured 1, partial 0.5, missed 0 and a facet the grader left out as missed', () => {
    expect(intentMatch(s, grade)).toBeCloseTo(1.5 / 4);
    expect(intentMatch(s, grade, 'explicit')).toBeUndefined();
  });

  test('a row and its table line: questions per turn, blocked, agreed, spec right, verbatim', () => {
    const episode: Episode = {
      scenario: s.id,
      turns: [{ ...turn('Spec G1 v1 (proposed) Q1 a? Q2 b?', 'project_update', 'task_send'), agreed: false }, { ...turn('Updated.'), agreed: true }],
      context: 'Spec G1 v1 (proposed)',
      taskMessages: [`Directive: "${s.directive}"`],
    };
    const row = rowOf(s, episode, grade);
    expect(row).toMatchObject({ questionsPerTurn: [2, 0], over3: 0, blocked: [], turnsToAgreed: 2, spec: true, specRight: true, verbatim: true });
    const summary = summarize([row], 'all');
    expect(summary).toMatchObject({ runs: 1, agreed: '1/1', turnsOver3: 0, blockedRuns: 0 });
    expect(tableRow('baseline', summary)).toMatch(/^\| baseline \| all \| 1 \| 0\.38 \|/);
  });
});
