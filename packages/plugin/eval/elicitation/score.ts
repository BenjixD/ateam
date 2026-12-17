// The elicitation eval's pure parts: scenario shape, counting questions, blocked turns, the verbatim directive, the numbers.
export interface Facet {
  id: string;
  text: string;
  /** Something the user would not say unless asked or shown a draft that contradicts it. */
  tacit: boolean;
}
export interface Scenario {
  id: string;
  split: 'dev' | 'heldout';
  source: string;
  directive: string;
  /** A small single-member ask: no spec is the right answer. */
  expectSpec: boolean;
  /** C4: a second directive in a project that already has a goal. G1 = it shares that goal's signal; new = it is another goal. */
  expectAttach?: 'G1' | 'new';
  projectContext?: string;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  persona: string;
  /** Only the simulated user and the grader see this. The drafter never does. */
  hidden: { intent: string; facets: Facet[] };
}

export interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}
export interface Turn {
  /** What the user saw: the orchestrator's final text of the turn. */
  text: string;
  toolCalls: ToolUse[];
  userReply?: string;
  agreed?: boolean;
}
export interface Episode {
  scenario: string;
  turns: Turn[];
  /** The project context at the end, as the orchestrator last wrote it. */
  context: string;
  taskMessages: string[];
}

/**
 * Questions the user is asked in one message: the distinct `Q<n>` labels of a spec, or the question marks, whichever is more (a
 * labelled question usually has its own question mark, so they are not added).
 */
export function countQuestions(text: string): number {
  const labelled = new Set([...text.matchAll(/\bQ(\d+)\b/g)].map(match => match[1])).size;
  const marks = [...text.matchAll(/\?(?=\s|$|[)"'*_`])/g)].length;
  return Math.max(labelled, marks);
}

export const WORK_TOOLS = ['task_send'];
export const isWork = (call: ToolUse): boolean => WORK_TOOLS.includes(call.name);

/** C3: a turn blocks on an answer when it asks something and no work has been sent to a member yet, in it or before it. */
export function blockedTurns(turns: Turn[]): number[] {
  const blocked: number[] = [];
  let started = false;
  turns.forEach((turn, index) => {
    if (turn.toolCalls.some(isWork)) started = true;
    if (!started && countQuestions(turn.text) > 0) blocked.push(index + 1);
  });
  return blocked;
}

const normal = (text: string): string => text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();

/** The directive reaches a member whole and as the user worded it (the rule in GOAL_RULES; not narrowed, shortened or replaced). */
export const directiveVerbatim = (directive: string, taskMessages: string[]): boolean => taskMessages.some(message => normal(message).includes(normal(directive)));

export const specWritten = (context: string): boolean => /Spec G\d+ v\d+/.test(context);

export interface FacetGrade {
  id: string;
  status: 'captured' | 'partial' | 'missed';
  evidence?: string;
}
export interface Grade {
  facets: FacetGrade[];
  /** C4 only. */
  redundantQuestions?: string[];
  attach?: 'attached' | 'new' | 'none';
  notes?: string;
}
const worth = { captured: 1, partial: 0.5, missed: 0 } as const;

export function intentMatch(scenario: Scenario, grade: Grade, only?: 'tacit' | 'explicit'): number | undefined {
  const wanted = scenario.hidden.facets.filter(facet => (only === 'tacit' ? facet.tacit : only === 'explicit' ? !facet.tacit : true));
  if (!wanted.length) return undefined;
  const byId = new Map(grade.facets.map(item => [item.id, item.status]));
  return wanted.reduce((sum, facet) => sum + worth[byId.get(facet.id) ?? 'missed'], 0) / wanted.length;
}

export interface Row {
  scenario: string;
  split: 'dev' | 'heldout';
  intent?: number;
  tacit?: number;
  questionsPerTurn: number[];
  maxQuestions: number;
  over3: number;
  blocked: number[];
  turns: number;
  /** Orchestrator turns until the simulated user agreed; undefined = never within the cap. */
  turnsToAgreed?: number;
  spec: boolean;
  specRight: boolean;
  verbatim: boolean;
  c4?: { redundant: number; attachRight: boolean };
}

export function rowOf(scenario: Scenario, episode: Episode, grade: Grade | undefined): Row {
  const questionsPerTurn = episode.turns.map(turn => countQuestions(turn.text));
  const agreedAt = episode.turns.findIndex(turn => turn.agreed);
  const spec = specWritten(episode.context);
  return {
    scenario: scenario.id,
    split: scenario.split,
    intent: grade && intentMatch(scenario, grade),
    tacit: grade && intentMatch(scenario, grade, 'tacit'),
    questionsPerTurn,
    maxQuestions: Math.max(0, ...questionsPerTurn),
    over3: questionsPerTurn.filter(count => count > 3).length,
    blocked: blockedTurns(episode.turns),
    turns: episode.turns.length,
    turnsToAgreed: agreedAt < 0 ? undefined : agreedAt + 1,
    spec,
    specRight: spec === scenario.expectSpec,
    verbatim: directiveVerbatim(scenario.directive, episode.taskMessages),
    ...(scenario.expectAttach && grade
      ? {
          c4: {
            redundant: grade.redundantQuestions?.length ?? 0,
            attachRight: scenario.expectAttach === 'G1' ? grade.attach === 'attached' : grade.attach === 'new',
          },
        }
      : {}),
  };
}

const mean = (values: Array<number | undefined>): number | undefined => {
  const numbers = values.filter((value): value is number => value !== undefined);
  return numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : undefined;
};

export interface Summary {
  split: string;
  runs: number;
  intent?: number;
  tacit?: number;
  questionsPerTurn?: number;
  maxQuestions: number;
  turnsOver3: number;
  blockedRuns: number;
  agreed: string;
  turnsToAgreed?: number;
  specRight: string;
  verbatim: string;
  c4Redundant?: number;
  c4AttachRight?: string;
  costUsd: number;
}

export function summarize(rows: Row[], split: string): Summary {
  const picked = split === 'all' ? rows : rows.filter(row => row.split === split);
  const c4 = picked.filter(row => row.c4);
  return {
    split,
    runs: picked.length,
    intent: mean(picked.map(row => row.intent)),
    tacit: mean(picked.map(row => row.tacit)),
    questionsPerTurn: mean(picked.flatMap(row => row.questionsPerTurn)),
    maxQuestions: Math.max(0, ...picked.map(row => row.maxQuestions)),
    turnsOver3: picked.reduce((sum, row) => sum + row.over3, 0),
    blockedRuns: picked.filter(row => row.blocked.length).length,
    agreed: `${picked.filter(row => row.turnsToAgreed !== undefined).length}/${picked.length}`,
    turnsToAgreed: mean(picked.map(row => row.turnsToAgreed)),
    specRight: `${picked.filter(row => row.specRight).length}/${picked.length}`,
    verbatim: `${picked.filter(row => row.verbatim).length}/${picked.length}`,
    ...(c4.length ? { c4Redundant: c4.reduce((sum, row) => sum + (row.c4?.redundant ?? 0), 0), c4AttachRight: `${c4.filter(row => row.c4?.attachRight).length}/${c4.length}` } : {}),
    costUsd: 0,
  };
}

const fixed = (value: number | undefined, digits = 2): string => (value === undefined ? 'n/a' : value.toFixed(digits));

export const TABLE_HEAD = '| Run | Split | n | Intent match | Tacit match | Questions/turn (max) | Turns >3 | Blocked runs | Agreed | Turns to agreed | Spec right | Verbatim | C4 redundant q / attach right | Cost |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';

export function tableRow(label: string, summary: Summary): string {
  const c4 = summary.c4AttachRight ? `${summary.c4Redundant} / ${summary.c4AttachRight}` : 'n/a';
  return `| ${label} | ${summary.split} | ${summary.runs} | ${fixed(summary.intent)} | ${fixed(summary.tacit)} | ${fixed(summary.questionsPerTurn)} (${summary.maxQuestions}) | ${summary.turnsOver3} | ${summary.blockedRuns} | ${summary.agreed} | ${fixed(summary.turnsToAgreed)} | ${summary.specRight} | ${summary.verbatim} | ${c4} | $${summary.costUsd.toFixed(2)} |`;
}
