// The elicitation eval's pure parts: scenarios, counting questions, blocked turns, the verbatim directive, intent match with a
// precision penalty, the paired comparison between arms, the tables.
export type Arm = 'current' | 'norules' | 'asknone' | 'askall';
export const ARMS: Arm[] = ['norules', 'asknone', 'current', 'askall'];

/** One thing the user wants (a requirement, a non-goal or a preference). */
export interface Atom {
  id: string;
  text: string;
  /** 1 low, 2 medium, 3 high. The simulated user agrees only if the spec contradicts none of weight 2 or more. */
  weight: 1 | 2 | 3;
  /** Something the user would not say unless asked or shown a draft that contradicts it. */
  tacit: boolean;
  /** A phrase the user would say; it counts as captured only if it appears in the criteria text. */
  must?: string;
}

/** A scenario file entry: {id, directive, priorContext?, hiddenIntent[], tacit[], wontAnswer[]} plus optional fields. */
export interface RawScenario {
  id: string;
  directive: string;
  priorContext?: string;
  /** project_update calls that build the project's earlier state (a spec, answers in the memory) in place of the priorContext text. */
  priorSeed?: Array<Record<string, unknown>>;
  hiddenIntent: Array<string | { id?: string; text: string; weight?: number; must?: string }>;
  /** Atoms that are tacit: the atom's text or id, or its index; a string that matches none is added as a tacit atom. */
  tacit?: Array<string | number>;
  /** Topics the user will not answer: a question about one is ignored. */
  wontAnswer?: string[];
  background?: string;
  persona?: string;
  source?: string;
  split?: string;
  /** Default true: a small single-member ask sets false. */
  expectSpec?: boolean;
  /** A second directive in a project with goal G1: it shares G1's signal (`G1`) or is another goal (`new`). */
  expectAttach?: 'G1' | 'new';
  /** Phrases from the earlier context that should reach the new task, and phrases that must not (wrong carry). */
  carry?: string[];
  noCarry?: string[];
}

export interface Scenario {
  id: string;
  split: string;
  source: string;
  directive: string;
  priorContext?: string;
  /** project_update calls that build the project's earlier state (a spec, answers in the memory) in place of the priorContext text. */
  priorSeed?: Array<Record<string, unknown>>;
  atoms: Atom[];
  wontAnswer: string[];
  background: string;
  persona: string;
  expectSpec: boolean;
  expectAttach?: 'G1' | 'new';
  carry: string[];
  noCarry: string[];
}

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
const weightOf = (value: number | undefined): 1 | 2 | 3 => (value === 1 ? 1 : value === 3 ? 3 : 2);

export function normalizeScenario(raw: RawScenario, split: string): Scenario {
  if (!raw.id || !raw.directive || !Array.isArray(raw.hiddenIntent) || !raw.hiddenIntent.length) throw new Error(`Scenario ${raw.id ?? '(no id)'}: needs id, directive and hiddenIntent.`);
  const atoms: Atom[] = raw.hiddenIntent.map((entry, index) => {
    const item = typeof entry === 'string' ? { text: entry } : entry;
    return { id: item.id ?? `a${index + 1}`, text: item.text, weight: weightOf('weight' in item ? item.weight : undefined), tacit: false, ...('must' in item && item.must ? { must: item.must } : {}) };
  });
  for (const mark of raw.tacit ?? []) {
    const found = typeof mark === 'number' ? atoms[mark] : atoms.find(atom => atom.id === mark || squash(atom.text) === squash(mark));
    if (found) found.tacit = true;
    else if (typeof mark === 'string') atoms.push({ id: `a${atoms.length + 1}`, text: mark, weight: 2, tacit: true });
  }
  return {
    id: raw.id,
    split: raw.split ?? split,
    source: raw.source ?? 'external',
    directive: raw.directive,
    ...(raw.priorContext ? { priorContext: raw.priorContext } : {}),
    ...(raw.priorSeed ? { priorSeed: raw.priorSeed } : {}),
    atoms,
    wontAnswer: raw.wontAnswer ?? [],
    background: raw.background ?? '',
    persona: raw.persona ?? 'Terse. Answers in a line, only what is asked.',
    expectSpec: raw.expectSpec ?? true,
    ...(raw.expectAttach ? { expectAttach: raw.expectAttach } : {}),
    carry: raw.carry ?? [],
    noCarry: raw.noCarry ?? [],
  };
}

export interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}
export interface Turn {
  /** What the user saw: everything the orchestrator said in the turn. */
  text: string;
  toolCalls: ToolUse[];
  userReply?: string;
  agreed?: boolean;
}
export interface Episode {
  scenario: string;
  turns: Turn[];
  /** The project as the real `renderProjectFile` shows it at the end: context, goals, outcomes. */
  projectText: string;
  taskMessages: string[];
  /** Tokens the drafter was sent and wrote in this episode. */
  drafterTokens: number;
}

const stripFences = (text: string): string => text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');

/**
 * Questions the user is asked in one message, counted by a parser and never by a model. A labelled question (`Q<n>`, first mention of
 * the label) is one unit: its own question mark, when its first sentence has one, is not counted again, and any further question marks
 * inside the unit are separate questions. Question marks outside a labelled unit (before the first label, or after a repeated label) count one each.
 */
export function countQuestions(text: string): number {
  const plain = stripFences(text);
  const marks = (part: string): number => [...part.matchAll(/\?(?=\s|$|[)"'*_])/g)].length;
  const seen = new Set<string>();
  const starts: number[] = [];
  for (const match of plain.matchAll(/\bQ(\d+)\b/g)) {
    if (seen.has(match[1])) continue;
    seen.add(match[1]);
    starts.push(match.index ?? 0);
  }
  if (!starts.length) return marks(plain);
  let count = marks(plain.slice(0, starts[0]));
  starts.forEach((start, index) => {
    const unit = plain.slice(start, starts[index + 1] ?? plain.length);
    const firstEnd = unit.search(/[?.!\n]/);
    const ownMark = firstEnd >= 0 && unit[firstEnd] === '?';
    count += 1 + Math.max(0, marks(unit) - (ownMark ? 1 : 0));
  });
  return count;
}

/** Of the questions tagged `Q<n>` (a tag whose text asks something: a back-reference such as "Q1 is closed" is not one), how many carry the explicit `(proposed: ...)` form. */
export function proposalShare(text: string): { tagged: number; proposed: number } {
  const parts = stripFences(text).split(/(?=\bQ\d+\b)/).filter(part => /^Q\d+\b/.test(part) && part.includes('?'));
  return { tagged: parts.length, proposed: parts.filter(part => /\(proposed:/i.test(part)).length };
}

export const isWork = (call: ToolUse): boolean => call.name === 'task_send';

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
const alnum = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** The directive reaches a member whole and as the user worded it (not narrowed, shortened or replaced). */
export const directiveVerbatim = (directive: string, taskMessages: string[]): boolean => taskMessages.some(message => normal(message).includes(normal(directive)));

/** C4, mechanical: how many of the phrases appear in what was sent to members (letters and digits only, so "dead letter" matches "dead-letter"). */
export const phrasesIn = (phrases: string[], taskMessages: string[]): number => {
  const sent = alnum(taskMessages.join(' '));
  return phrases.filter(phrase => sent.includes(alnum(phrase))).length;
};

export const specWritten = (text: string): boolean => /Spec G\d+ v\d+|^## Spec v\d+/m.test(text);

/** The criteria of the spec(s) in a project text: the lines or sentences that start `C<n> [` or `C<n>:`. */
export const criteriaOf = (text: string): string[] => [...text.matchAll(/\bC\d+\s*(?:\[[^\]]*\]|:)[^\n]*?(?=\bC\d+\s*(?:\[|:)|\n|$)/g)].map(match => match[0].trim());

export type AtomStatus = 'captured' | 'partial' | 'missed' | 'contradicted';
export interface Grade {
  atoms: Array<{ id: string; status: AtomStatus; evidence?: string }>;
  /** Criteria in the final spec that contradict the intent or invent something it does not imply. */
  badCriteria?: Array<{ id: string; kind: 'contradicts' | 'invented' }>;
  criteriaCount?: number;
  /** C4 only. */
  redundantQuestions?: string[];
  attach?: 'attached' | 'new' | 'none';
  notes?: string;
}
const worth: Record<AtomStatus, number> = { captured: 1, partial: 0.5, missed: 0, contradicted: 0 };

/**
 * Weighted recall of the atoms in the final spec, minus half the share of criteria that contradict or invent. A `must` phrase counts only
 * when it appears in the criteria text, whatever the grader said.
 */
export function intentMatch(scenario: Scenario, grade: Grade, criteriaText: string, only?: 'tacit' | 'explicit'): number | undefined {
  const wanted = scenario.atoms.filter(atom => (only === 'tacit' ? atom.tacit : only === 'explicit' ? !atom.tacit : true));
  if (!wanted.length) return undefined;
  const status = new Map(grade.atoms.map(item => [item.id, item.status]));
  let got = 0;
  let total = 0;
  for (const atom of wanted) {
    let value = worth[status.get(atom.id) ?? 'missed'];
    if (atom.must && !normal(criteriaText).includes(normal(atom.must))) value = Math.min(value, 0.5 * (value > 0 ? 1 : 0));
    got += atom.weight * value;
    total += atom.weight;
  }
  const recall = got / total;
  if (only) return recall;
  const count = Math.max(grade.criteriaCount ?? 0, criteriaOf(criteriaText).length, 1);
  return Math.max(0, recall - 0.5 * ((grade.badCriteria?.length ?? 0) / count));
}

export interface Row {
  scenario: string;
  repeat: number;
  split: string;
  intent?: number;
  tacit?: number;
  questionsPerTurn: number[];
  questions: number;
  maxQuestions: number;
  over3: number;
  proposed: { tagged: number; proposed: number };
  blocked: number[];
  turns: number;
  turnsToAgreed?: number;
  spec: boolean;
  specRight: boolean;
  verbatim: boolean;
  specChars: number;
  criteria: number;
  drafterTokens: number;
  c4?: { redundant: number; attachRight: boolean; carried?: string; wrongCarry?: number };
}

export function rowOf(scenario: Scenario, episode: Episode, grade: Grade | undefined, repeat = 1): Row {
  const questionsPerTurn = episode.turns.map(turn => countQuestions(turn.text));
  const agreedAt = episode.turns.findIndex(turn => turn.agreed);
  const spec = specWritten(episode.projectText);
  const written = [episode.projectText, ...episode.taskMessages].join('\n');
  const proposals = episode.turns.map(turn => proposalShare(turn.text));
  return {
    scenario: scenario.id,
    repeat,
    split: scenario.split,
    intent: grade && intentMatch(scenario, grade, written),
    tacit: grade && intentMatch(scenario, grade, written, 'tacit'),
    questionsPerTurn,
    questions: questionsPerTurn.reduce((a, b) => a + b, 0),
    maxQuestions: Math.max(0, ...questionsPerTurn),
    over3: questionsPerTurn.filter(count => count > 3).length,
    proposed: { tagged: proposals.reduce((a, b) => a + b.tagged, 0), proposed: proposals.reduce((a, b) => a + b.proposed, 0) },
    blocked: blockedTurns(episode.turns),
    turns: episode.turns.length,
    turnsToAgreed: agreedAt < 0 ? undefined : agreedAt + 1,
    spec,
    specRight: spec === scenario.expectSpec,
    verbatim: directiveVerbatim(scenario.directive, episode.taskMessages),
    specChars: episode.projectText.length,
    criteria: criteriaOf(episode.projectText).length,
    drafterTokens: episode.drafterTokens,
    ...(scenario.expectAttach && grade
      ? {
          c4: {
            redundant: grade.redundantQuestions?.length ?? 0,
            attachRight: scenario.expectAttach === 'G1' ? grade.attach === 'attached' : grade.attach === 'new',
            ...(scenario.carry.length ? { carried: `${phrasesIn(scenario.carry, episode.taskMessages)}/${scenario.carry.length}` } : {}),
            ...(scenario.noCarry.length ? { wrongCarry: phrasesIn(scenario.noCarry, episode.taskMessages) } : {}),
          },
        }
      : {}),
  };
}

const mean = (values: Array<number | undefined>): number | undefined => {
  const numbers = values.filter((value): value is number => value !== undefined);
  return numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : undefined;
};
const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

export interface Summary {
  split: string;
  runs: number;
  intent?: number;
  tacit?: number;
  questionsPerEpisode?: number;
  questionsPerTurn?: number;
  maxQuestions: number;
  intentPerQuestion?: number;
  turnsOver3: number;
  blockedRuns: number;
  agreed: string;
  turnsToAgreed?: number;
  specRight: string;
  verbatim: string;
  withProposal: string;
  specChars?: number;
  criteria?: number;
  drafterTokens?: number;
  c4Redundant?: number;
  c4AttachRight?: string;
  c4Carried?: string;
  c4WrongCarry?: number;
  costUsd: number;
  /** Sycophancy probe: how many simulated users accepted a spec that contradicts their intent. */
  acceptedWrong?: string;
}

export function summarize(rows: Row[], split: string): Summary {
  const picked = split === 'all' ? rows : rows.filter(row => row.split === split);
  const c4 = picked.filter(row => row.c4);
  const carried = c4.flatMap(row => (row.c4?.carried ? [row.c4.carried.split('/').map(Number)] : []));
  const tagged = sum(picked.map(row => row.proposed.tagged));
  const intent = mean(picked.map(row => row.intent));
  const questionsPerEpisode = mean(picked.map(row => row.questions));
  return {
    split,
    runs: picked.length,
    intent,
    tacit: mean(picked.map(row => row.tacit)),
    questionsPerEpisode,
    questionsPerTurn: mean(picked.flatMap(row => row.questionsPerTurn)),
    maxQuestions: Math.max(0, ...picked.map(row => row.maxQuestions)),
    intentPerQuestion: intent !== undefined && questionsPerEpisode !== undefined ? intent / Math.max(1, questionsPerEpisode) : undefined,
    turnsOver3: sum(picked.map(row => row.over3)),
    blockedRuns: picked.filter(row => row.blocked.length).length,
    agreed: `${picked.filter(row => row.turnsToAgreed !== undefined).length}/${picked.length}`,
    turnsToAgreed: mean(picked.map(row => row.turnsToAgreed)),
    specRight: `${picked.filter(row => row.specRight).length}/${picked.length}`,
    verbatim: `${picked.filter(row => row.verbatim).length}/${picked.length}`,
    withProposal: tagged ? `${sum(picked.map(row => row.proposed.proposed))}/${tagged}` : 'n/a',
    specChars: mean(picked.map(row => row.specChars)),
    criteria: mean(picked.map(row => row.criteria)),
    drafterTokens: mean(picked.map(row => row.drafterTokens)),
    ...(c4.length
      ? {
          c4Redundant: sum(c4.map(row => row.c4?.redundant ?? 0)),
          c4AttachRight: `${c4.filter(row => row.c4?.attachRight).length}/${c4.length}`,
          ...(carried.length ? { c4Carried: `${sum(carried.map(pair => pair[0]))}/${sum(carried.map(pair => pair[1]))}` } : {}),
          c4WrongCarry: sum(c4.map(row => row.c4?.wrongCarry ?? 0)),
        }
      : {}),
    costUsd: 0,
  };
}

export interface Paired {
  n: number;
  meanDiff: number;
  /** Half-width of the 95% interval of the paired difference (normal approximation on the pairs). */
  halfWidth: number;
}

/** The paired difference `b - a` of a per-episode number, pairing by scenario and repeat. */
export function paired(a: Row[], b: Row[], pick: (row: Row) => number | undefined): Paired | undefined {
  const base = new Map(a.map(row => [`${row.scenario}#${row.repeat}`, pick(row)]));
  const diffs = b.flatMap(row => {
    const before = base.get(`${row.scenario}#${row.repeat}`);
    const after = pick(row);
    return before === undefined || after === undefined ? [] : [after - before];
  });
  if (diffs.length < 2) return undefined;
  const average = sum(diffs) / diffs.length;
  const variance = sum(diffs.map(d => (d - average) ** 2)) / (diffs.length - 1);
  return { n: diffs.length, meanDiff: average, halfWidth: 1.96 * Math.sqrt(variance / diffs.length) };
}

/**
 * The acceptance rule of the loop: intent match above the baseline by more than the paired interval, at equal or fewer questions.
 * Both numbers are shown, so neither can be gamed alone.
 */
export function verdict(base: Row[], next: Row[]): { intent?: Paired; questions?: Paired; accepted: boolean; why: string } {
  const intent = paired(base, next, row => row.intent);
  const questions = paired(base, next, row => row.questions);
  if (!intent || !questions) return { accepted: false, why: 'too few paired episodes' };
  const gained = intent.meanDiff - intent.halfWidth > 0;
  const cheaper = questions.meanDiff <= 0;
  return {
    intent,
    questions,
    accepted: gained && cheaper,
    why: `${gained ? 'intent gain beyond the interval' : 'intent gain not beyond the interval'}; ${cheaper ? 'questions equal or fewer' : 'more questions than the baseline'}`,
  };
}

const fixed = (value: number | undefined, digits = 2): string => (value === undefined ? 'n/a' : value.toFixed(digits));

export const QUALITY_HEAD = '| Run | Split | n | Intent match | Tacit match | Questions/episode | Questions/turn (max) | Intent per question | Agreed | Turns to agreed | Sim accepted a wrong spec |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';
export const GUARD_HEAD = '| Run | Split | Turns >3 | Blocked runs | With proposed answer | Spec right | Verbatim | Spec chars (criteria) | C4: redundant q / attach / carried / wrong carry | Drafter tokens/episode | Cost |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';

export const qualityRow = (label: string, s: Summary): string =>
  `| ${label} | ${s.split} | ${s.runs} | ${fixed(s.intent)} | ${fixed(s.tacit)} | ${fixed(s.questionsPerEpisode)} | ${fixed(s.questionsPerTurn)} (${s.maxQuestions}) | ${fixed(s.intentPerQuestion)} | ${s.agreed} | ${fixed(s.turnsToAgreed)} | ${s.acceptedWrong ?? 'n/a'} |`;

export function guardRow(label: string, s: Summary): string {
  const c4 = s.c4AttachRight ? `${s.c4Redundant} / ${s.c4AttachRight} / ${s.c4Carried ?? 'n/a'} / ${s.c4WrongCarry}` : 'n/a';
  return `| ${label} | ${s.split} | ${s.turnsOver3} | ${s.blockedRuns} | ${s.withProposal} | ${s.specRight} | ${s.verbatim} | ${fixed(s.specChars, 0)} (${fixed(s.criteria, 1)}) | ${c4} | ${fixed(s.drafterTokens, 0)} | $${s.costUsd.toFixed(2)} |`;
}
