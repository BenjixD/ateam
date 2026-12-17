// The phase 1a stop-rule tally (goals-engineering design 10.3 and the adversary's round 2): after about 10 specs, fall back to the
// checklist plus the coverage line (B0) if the specs are not worth reading, or if they do harm. Pure: data.ts loads the inputs.
import { canBlock, hasSignal, parseSpecs, unitsOf, type ParsedSpec } from './spec';
import { PR30_ROUNDS, type PrRounds, type Reaction, type SpecAcceptance } from './audit';

export interface Thresholds { minSpecs: number; minReaction: number; minBlocking: number; maxUnverifiable: number; maxRejected: number; baselineRounds: number }

/** The thresholds are judgement defaults set before running, not derived (design 10.3). */
export const THRESHOLDS: Thresholds = {
  /** Specs to collect before the rule is applied. */
  minSpecs: 10,
  /** (a) Fewer than this share of specs got a reaction (ok, edit or answer). */
  minReaction: 0.3,
  /** (b) Fewer than this share of specs had a criterion that can block, beyond the directive. */
  minBlocking: 0.3,
  /** (c) More than this share of goals ended "unverifiable: no executable signal". */
  maxUnverifiable: 0.5,
  /** Harm: more than this share of tagged checklist or criterion findings were rejected as irrelevant. */
  maxRejected: 0.5,
  /** Harm: review rounds per PR above PR #30's. */
  baselineRounds: PR30_ROUNDS,
};

export interface TallyInput {
  /** Every spec text found (PROJECT.md, HISTORY.md, the timeline). Directives are counted over all of them; the rules read the latest version of each goal. */
  specs: ParsedSpec[];
  acceptance: SpecAcceptance[];
  /** HISTORY.md and PROJECT.md text: where a goal is said to end unverifiable. */
  history: string;
  /** Review reports and history text: where findings are tagged `checklist:<item>` or `criterion:<id>` and marked. */
  findingTexts: string[];
  prRounds: PrRounds[];
}

export interface RuleResult {
  id: 'a' | 'b' | 'c' | 'harm-findings' | 'harm-rounds';
  name: string;
  /** What was measured, or undefined when the inputs have no data for it. */
  value?: number;
  threshold: string;
  /** undefined: no data. */
  tripped?: boolean;
  detail: string;
}

export interface Tally {
  /** Spec'd directives: the unit the "about 10 specs" of the stop rule counts (a goal can take many). */
  specs: number;
  /** Goals those specs make up: the unit of rule (c) alone, at each goal's latest version. Rules (a) and (b) use the directives, like `specs`. */
  goalCount: number;
  enough: boolean;
  goals: string[];
  reactions: Record<Reaction | 'unknown', number>;
  climbMisses: number;
  rules: RuleResult[];
  verdict: 'continue' | 'fall back to B0 + coverage line' | 'not enough specs yet';
  /** Rules that would trip on today's data (shown also before the minimum is reached). */
  provisional: string[];
  gaps: string[];
}

/** One spec per goal: the highest version seen. */
export function latestSpecs(specs: ParsedSpec[]): ParsedSpec[] {
  const by = new Map<string, ParsedSpec>();
  for (const spec of specs) { const known = by.get(spec.goal); if (!known || spec.version >= known.version) by.set(spec.goal, spec); }
  return [...by.values()].sort((a, b) => Number(a.goal.slice(1)) - Number(b.goal.slice(1)));
}

/**
 * The spec'd directives in everything the orchestrator wrote: each distinct directive quote once per goal, however often `project_update`
 * rewrote the same context. A directive attached to an existing goal counts; an amended version of the same does not.
 */
export function specdDirectives(specs: ParsedSpec[]): number {
  return new Set(specs.flatMap(unitsOf)).size;
}

/** Goals that the history says ended unverifiable. */
export function unverifiableGoals(history: string): string[] {
  const out = new Set<string>();
  for (const line of history.split('\n')) if (/unverifiable/i.test(line)) for (const goal of line.match(/\bG\d+\b/g) ?? []) out.add(goal);
  return [...out];
}

const FINDING = /\b(?:checklist|criterion)\s*:\s*[\w-]+/i;

/** Findings tagged `checklist:<item>` or `criterion:<id>` and marked on the same line `accepted` or `rejected-irrelevant`. */
export function taggedFindings(texts: string[]): { accepted: number; rejected: number } {
  let accepted = 0;
  let rejected = 0;
  for (const text of texts) for (const line of text.split('\n')) {
    if (!FINDING.test(line)) continue;
    if (/rejected-irrelevant/i.test(line)) rejected++;
    else if (/\baccepted\b/i.test(line)) accepted++;
  }
  return { accepted, rejected };
}

const share = (part: number, whole: number) => (whole === 0 ? undefined : part / whole);
const pct = (value: number | undefined) => (value === undefined ? 'no data' : `${Math.round(value * 100)}%`);

export function tally(input: TallyInput, t: Thresholds = THRESHOLDS): Tally {
  const specs = latestSpecs(input.specs);
  const n = specs.length;
  const gaps: string[] = [];
  // The unit of the readiness count and of rules (a) and (b) is the same: a spec'd directive. Each is judged on the spec as it stood
  // for it (the presentation's own entry), else on the goal's label or its latest version.
  const units = new Map<string, { goal: string; spec: ParsedSpec }>();
  for (const spec of input.specs) for (const unit of unitsOf(spec)) if (!units.has(unit) || spec.version >= units.get(unit)!.spec.version) units.set(unit, { goal: spec.goal, spec });
  const directives = units.size;
  const entryFor = (unit: string, goal: string) => input.acceptance.find(entry => entry.unit === unit) ?? input.acceptance.find(entry => entry.unit === undefined && entry.goal === goal);
  const reactions: Tally['reactions'] = { ok: 0, edit: 0, answer: 0, ignore: 0, unknown: 0 };
  let inferred = 0;
  let blocking = 0;
  for (const [unit, { goal, spec }] of units) {
    const entry = entryFor(unit, goal);
    reactions[entry?.reaction ?? 'unknown']++;
    if (entry?.uncertain) inferred++;
    if ((entry?.spec ?? latestSpecs(input.specs).find(latest => latest.goal === goal) ?? spec).criteria.some(canBlock)) blocking++;
  }
  const known = directives - reactions.unknown;
  if (directives > 0 && reactions.unknown) gaps.push(`${reactions.unknown} of ${directives} specs have no known reaction: pass the orchestrator's timeline (--agent) or label them (\`Spec G5 reaction: ok|edit|answer|ignore\` in HISTORY.md)`);
  if (inferred) gaps.push(`${inferred} specs count as "answer" only because the user wrote something that was not a yes and no amend followed: label them if it was chatter`);

  const unverifiableHistory = new Set(unverifiableGoals(input.history));
  const noSignal = specs.filter(spec => !hasSignal(spec));
  const unverifiable = specs.filter(spec => !hasSignal(spec) || unverifiableHistory.has(spec.goal)).length;
  const findings = taggedFindings(input.findingTexts);
  const tagged = findings.accepted + findings.rejected;
  const roundsMean = input.prRounds.length ? input.prRounds.reduce((sum, pr) => sum + pr.rounds, 0) / input.prRounds.length : undefined;
  const reacted = reactions.ok + reactions.edit + reactions.answer;

  const rules: RuleResult[] = [
    { id: 'a', name: 'user reaction', value: share(reacted, known), threshold: `< ${pct(t.minReaction)} of specs`, tripped: known ? reacted / known < t.minReaction : undefined,
      detail: `${reacted} of ${known} specs got ok, an edit or an answer (ok ${reactions.ok}, edit ${reactions.edit}, answer ${reactions.answer}, ignore ${reactions.ignore})` },
    { id: 'b', name: 'blocking criterion beyond the directive', value: share(blocking, directives), threshold: `< ${pct(t.minBlocking)} of specs`, tripped: directives ? blocking / directives < t.minBlocking : undefined,
      detail: `${blocking} of ${directives} specs have a criterion that can block (by user, or approved with a signal check)` },
    { id: 'c', name: 'ended unverifiable', value: share(unverifiable, n), threshold: `> ${pct(t.maxUnverifiable)} of goals`, tripped: n ? unverifiable / n > t.maxUnverifiable : undefined,
      detail: `${unverifiable} of ${n} goals have no signal criterion (${noSignal.length}) or are said to end unverifiable in the history (${unverifiableHistory.size})` },
    { id: 'harm-findings', name: 'findings rejected as irrelevant', ...(tagged ? { value: findings.rejected / tagged } : {}), threshold: `> ${pct(t.maxRejected)} of tagged findings`,
      ...(tagged > 0 ? { tripped: findings.rejected / tagged > t.maxRejected } : {}), detail: `${findings.rejected} of ${tagged} tagged findings rejected-irrelevant, ${findings.accepted} accepted` },
    { id: 'harm-rounds', name: 'review rounds per PR', ...(roundsMean !== undefined ? { value: roundsMean } : {}), threshold: `> ${t.baselineRounds} (PR #30)`,
      ...(roundsMean !== undefined ? { tripped: roundsMean > t.baselineRounds } : {}), detail: roundsMean === undefined ? 'no review tasks with a PR' : `mean ${roundsMean.toFixed(1)} rounds over ${input.prRounds.length} PRs, most ${Math.max(...input.prRounds.map(pr => pr.rounds))}` },
  ];
  if (!tagged) gaps.push('no findings are tagged checklist:<item> or criterion:<id> with accepted or rejected-irrelevant: the harm rule on findings has no data');
  if (!input.prRounds.length) gaps.push('no review tasks per PR: pass --team');

  const tripped = rules.filter(rule => rule.tripped);
  const enough = directives >= t.minSpecs;
  return {
    specs: directives, goalCount: n, enough, goals: specs.map(spec => spec.goal), reactions, climbMisses: input.acceptance.reduce((sum, entry) => sum + entry.climbMisses.length, 0), rules, gaps,
    provisional: enough ? [] : tripped.map(rule => rule.name),
    verdict: !enough ? 'not enough specs yet' : tripped.length ? 'fall back to B0 + coverage line' : 'continue',
  };
}

/** Specs from texts in any of the places that hold them. */
export const specsFrom = (...texts: Array<string | undefined>): ParsedSpec[] => texts.flatMap(text => parseSpecs(text));

export function renderTally(result: Tally, t: Thresholds = THRESHOLDS): string {
  const lines = [
    `Stop rule (design 10.3): ${result.specs} spec'd directives over ${result.goalCount} goals${result.goals.length ? ` (${result.goals.join(', ')})` : ''}; applied from ${t.minSpecs} directives.`,
    `Climb misses: ${result.climbMisses}.`,
  ];
  for (const rule of result.rules) lines.push(`  ${rule.tripped === undefined ? 'no data' : rule.tripped ? 'TRIPPED' : 'ok     '}  (${rule.id}) ${rule.name}: ${rule.id === 'harm-rounds' ? (rule.value === undefined ? 'no data' : rule.value.toFixed(1)) : pct(rule.value)}  [trips ${rule.threshold}]  ${rule.detail}`);
  if (result.provisional.length) lines.push(`Would trip on today's data: ${result.provisional.join(', ')}.`);
  for (const gap of result.gaps) lines.push(`Gap: ${gap}.`);
  lines.push(`Verdict: ${result.verdict}.`);
  return lines.join('\n');
}
