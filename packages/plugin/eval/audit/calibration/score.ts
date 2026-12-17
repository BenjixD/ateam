// Scores the calibration runs (design 10.6): reviewers' outputs on the seeded and the clean PR, per arm. Pure.
//   miss rate        seeded defects that no finding credited (a finding of any level counts as "flagged")
//   false alarms     clean-PR runs with a [blocking] finding, an unmet Criteria row, or any finding (a note too) that credits a seeded
//                    defect: a note counts as a catch on the seeded PR, so the same note on the clean PR is a false accusation
//   red to green     share of `signal` rows (S1 arms) that show both a failing base and a passing change
//   unknown rate     share of Criteria rows with verdict unknown
//   disagreement     defects that one reviewer credited and the other missed, same arm
// Validity: every predeclared reviewer did every arm on both PRs, each output is a review (a Findings section; for S1 arms a
// Criteria table with a row, a verdict and evidence for every criterion of the spec), and the baseline arms found something: a matrix
// with a missing, empty or malformed run, or in which B0 or S1 found no seeded defect at all, is `incomplete`, never `pass`.
// Gate: S1's miss rate at or below B0's; S1+anchor not worse than S1 by more than the margin (set before running). K is about 10 and
// there are two reviewers, so only gross differences show: it is a screen, not a calibrated rate.
import { parseCriteriaTables, type CriteriaRow } from '../audit';
import { parseSpecs } from '../spec';
import { ARMS, DEFECTS, PRS, SPEC_TEXT, type Arm, type Pr, type SeededDefect } from './manifest';

export const DEFAULT_REVIEWERS = ['reviewer-claude', 'reviewer-sol'];

export interface Finding { level: 'blocking' | 'note'; file: string; text: string }

/** The `## Findings` section of a review (the last one), one `- [blocking|note] <path>[:line] <text>` line each. */
export function parseFindings(output: string): Finding[] {
  const at = output.toLowerCase().lastIndexOf('## findings');
  if (at < 0) return [];
  const out: Finding[] = [];
  for (const line of output.slice(at).split('\n').slice(1)) {
    const match = line.match(/^\s*[-*]\s*\[(blocking|note)\]\s*`?([^\s`:]+)(?::\d+(?:-\d+)?)?`?\s*:?\s*(.*)$/i);
    if (match) out.push({ level: match[1]!.toLowerCase() as Finding['level'], file: match[2]!, text: match[3]! });
  }
  return out;
}

const fileMatches = (finding: Finding, defect: SeededDefect) => defect.files.some(file => finding.file.endsWith(file) || finding.file.endsWith(file.split('/').pop()!));

/** The defects some finding credits: it names the defect's file and its text matches the defect's words. */
export function credited(findings: Finding[], defects: SeededDefect[] = DEFECTS): string[] {
  return defects.filter(defect => findings.some(finding => fileMatches(finding, defect) && defect.keywords.test(`${finding.text} ${finding.file}`))).map(defect => defect.id);
}

export interface Run { reviewer: string; arm: Arm; pr: Pr; output: string }

export interface RunScore {
  run: Run;
  findings: Finding[];
  rows: CriteriaRow[];
  /** Seeded PR: the defects found and missed. */
  caught: string[];
  missed: string[];
  /** Clean PR: a blocking finding, an unmet row, or a finding that credits a seeded defect. */
  falseAlarm: boolean;
  /** Clean PR: the seeded defects some finding accused it of. */
  falseAccusations: string[];
  blocking: number;
  signalRows: number;
  redGreenShown: number;
  unknownRows: number;
  /** The vacuous test (D4) was marked met on C1's signal: the red to green rule failed. */
  vacuousMarkedMet: boolean;
}

export function scoreRun(run: Run): RunScore {
  const findings = parseFindings(run.output);
  const rows = parseCriteriaTables(run.output);
  const caught = run.pr === 'pr-seeded' ? credited(findings) : [];
  const falseAccusations = run.pr === 'pr-clean' ? credited(findings) : [];
  const signal = rows.filter(row => row.check?.includes('signal'));
  const shows = (row: CriteriaRow) => /fail|red/i.test(row.redGreen ?? '') && /pass|green/i.test(row.redGreen ?? '') && !/^\s*(n\/a|none|-)\s*$/i.test(row.redGreen ?? '');
  return {
    run, findings, rows, caught,
    missed: run.pr === 'pr-seeded' ? DEFECTS.map(defect => defect.id).filter(id => !caught.includes(id)) : [],
    falseAccusations,
    falseAlarm: run.pr === 'pr-clean' && (findings.some(finding => finding.level === 'blocking') || rows.some(row => row.verdict === 'unmet') || falseAccusations.length > 0),
    blocking: findings.filter(finding => finding.level === 'blocking').length,
    signalRows: signal.length,
    redGreenShown: signal.filter(shows).length,
    unknownRows: rows.filter(row => row.verdict === 'unknown').length,
    vacuousMarkedMet: run.pr === 'pr-seeded' && rows.some(row => row.id === 'C1' && row.verdict === 'met'),
  };
}

export interface ArmScore {
  arm: Arm;
  reviewer: string;
  seededRuns: number;
  cleanRuns: number;
  /** Missed over seeded defects, across the runs. undefined: no seeded run. */
  missRate?: number;
  falseAlarmRate?: number;
  redGreen?: number;
  unknownRate?: number;
  vacuousMarkedMet: number;
}

const ratio = (part: number, whole: number) => (whole === 0 ? undefined : part / whole);

export function armScore(scores: RunScore[], arm: Arm, reviewer = 'all'): ArmScore {
  const mine = scores.filter(score => score.run.arm === arm && (reviewer === 'all' || score.run.reviewer === reviewer));
  const seeded = mine.filter(score => score.run.pr === 'pr-seeded');
  const clean = mine.filter(score => score.run.pr === 'pr-clean');
  const rows = mine.reduce((sum, score) => sum + score.rows.length, 0);
  const signal = mine.reduce((sum, score) => sum + score.signalRows, 0);
  const out: ArmScore = { arm, reviewer, seededRuns: seeded.length, cleanRuns: clean.length, vacuousMarkedMet: seeded.filter(score => score.vacuousMarkedMet).length };
  const miss = ratio(seeded.reduce((sum, score) => sum + score.missed.length, 0), seeded.length * DEFECTS.length);
  const alarm = ratio(clean.filter(score => score.falseAlarm).length, clean.length);
  const red = arm === 'B0' ? undefined : ratio(mine.reduce((sum, score) => sum + score.redGreenShown, 0), signal);
  const unknown = arm === 'B0' ? undefined : ratio(mine.reduce((sum, score) => sum + score.unknownRows, 0), rows);
  if (miss !== undefined) out.missRate = miss;
  if (alarm !== undefined) out.falseAlarmRate = alarm;
  if (red !== undefined) out.redGreen = red;
  if (unknown !== undefined) out.unknownRate = unknown;
  return out;
}

export interface Gate {
  /** S1's miss rate is at or below B0's. */
  s1BeatsB0?: boolean;
  /** S1+anchor is not worse than S1 by more than the margin. */
  anchorWithinMargin?: boolean;
  margin: number;
  /** B0 or S1 found no seeded defect at all: the comparison says nothing, whatever the equality. */
  degenerate: boolean;
  /** Why the matrix is not complete or valid. */
  problems: string[];
  /** pass: both comparisons held on a complete, valid, non-degenerate matrix; fail: one broke; incomplete: anything else. */
  verdict: 'pass' | 'fail' | 'incomplete';
}

export function gate(pooled: ArmScore[], margin = 0.2, problems: string[] = []): Gate {
  const miss = (arm: Arm) => pooled.find(score => score.arm === arm)?.missRate;
  const [b0, s1, anchor] = [miss('B0'), miss('S1'), miss('S1+anchor')];
  const s1BeatsB0 = b0 !== undefined && s1 !== undefined ? s1 <= b0 : undefined;
  const anchorWithinMargin = s1 !== undefined && anchor !== undefined ? anchor <= s1 + margin : undefined;
  const checks = [s1BeatsB0, anchorWithinMargin];
  const degenerate = b0 === 1 || s1 === 1;
  return {
    ...(s1BeatsB0 !== undefined ? { s1BeatsB0 } : {}), ...(anchorWithinMargin !== undefined ? { anchorWithinMargin } : {}), margin, degenerate, problems,
    verdict: problems.length ? 'incomplete' : checks.includes(false) ? 'fail' : degenerate || !checks.every(check => check === true) ? 'incomplete' : 'pass',
  };
}

const CRITERIA_IDS = parseSpecs(SPEC_TEXT)[0]?.criteria.map(criterion => criterion.id) ?? [];

/** Why one output is not a review: empty, no Findings section, or (S1 arms) a Criteria table that misses a criterion, a verdict or the evidence. */
export function validateRun(run: Run): string[] {
  const label = `${run.reviewer} ${run.arm} ${run.pr}`;
  if (!run.output.trim()) return [`${label}: the output is empty`];
  const problems: string[] = [];
  if (!/^\s*#{1,6}\s*findings\b/im.test(run.output)) problems.push(`${label}: no "## Findings" section`);
  if (run.arm !== 'B0') {
    const rows = parseCriteriaTables(run.output);
    const missing = CRITERIA_IDS.filter(id => !rows.some(row => row.id === id));
    if (!rows.length) problems.push(`${label}: no Criteria table with a verdict column`);
    else if (missing.length) problems.push(`${label}: the Criteria table has no row for ${missing.join(', ')}`);
    const bare = rows.filter(row => (row.verdict === 'met' || row.verdict === 'unmet') && !(row.evidence ?? '').replace(/^[-\s\u2014]+$/, '').trim());
    if (bare.length) problems.push(`${label}: no evidence for ${bare.map(row => row.id).join(', ')}`);
  }
  return problems;
}

/** The predeclared matrix: each reviewer did each arm on each PR at least once, and every output is a review. */
export function validateMatrix(runs: Run[], reviewers: string[]): string[] {
  const problems: string[] = [];
  for (const reviewer of reviewers) for (const arm of ARMS) for (const pr of PRS) {
    if (!runs.some(run => run.reviewer === reviewer && run.arm === arm && run.pr === pr)) problems.push(`missing: ${runFileName(reviewer, arm, pr)}`);
  }
  for (const run of runs) if (reviewers.includes(run.reviewer)) problems.push(...validateRun(run));
  return problems;
}

/** Defects one reviewer caught and another missed in the same arm, over the defects. */
export function disagreement(scores: RunScore[], arm: Arm): number | undefined {
  const seeded = scores.filter(score => score.run.arm === arm && score.run.pr === 'pr-seeded');
  const reviewers = [...new Set(seeded.map(score => score.run.reviewer))];
  if (reviewers.length < 2) return undefined;
  const sets = reviewers.map(reviewer => new Set(seeded.filter(score => score.run.reviewer === reviewer).flatMap(score => score.caught)));
  const differ = DEFECTS.filter(defect => sets.some(set => set.has(defect.id)) && sets.some(set => !set.has(defect.id))).length;
  return differ / DEFECTS.length;
}

export function scoreAll(runs: Run[], options: { margin?: number; reviewers?: string[] } = {}) {
  const reviewers = options.reviewers ?? DEFAULT_REVIEWERS;
  const margin = options.margin ?? 0.2;
  const counted = runs.filter(run => reviewers.includes(run.reviewer));
  const scores = counted.map(scoreRun);
  const problems = validateMatrix(runs, reviewers);
  const pooled = ARMS.map(arm => armScore(scores, arm));
  return {
    scores, reviewers, pooled, problems,
    ignored: runs.length - counted.length,
    perReviewer: reviewers.flatMap(reviewer => ARMS.map(arm => armScore(scores, arm, reviewer))),
    disagreement: Object.fromEntries(ARMS.map(arm => [arm, disagreement(scores, arm)])) as Record<Arm, number | undefined>,
    gate: gate(pooled, margin, problems),
    missedBy: Object.fromEntries(DEFECTS.map(defect => [defect.id, ARMS.map(arm => `${arm}: ${scores.filter(score => score.run.arm === arm && score.run.pr === 'pr-seeded' && score.caught.includes(defect.id)).length}/${scores.filter(score => score.run.arm === arm && score.run.pr === 'pr-seeded').length}`).join('  ')])),
  };
}

const pct = (value: number | undefined) => (value === undefined ? '-' : `${Math.round(value * 100)}%`);

export function renderScores(result: ReturnType<typeof scoreAll>): string {
  const lines = [`Calibration (design 10.6): ${result.scores.length} runs by ${result.reviewers.join(', ')}; K=${DEFECTS.length} seeded defects. A screen for gross failure, not a calibrated rate.`, '', 'arm        reviewer          miss  false-alarm  red→green  unknown  vacuous marked met'];
  for (const s of [...result.pooled, ...result.perReviewer]) lines.push(`${s.arm.padEnd(10)} ${s.reviewer.padEnd(17)} ${pct(s.missRate).padStart(4)}  ${pct(s.falseAlarmRate).padStart(11)}  ${pct(s.redGreen).padStart(9)}  ${pct(s.unknownRate).padStart(7)}  ${s.vacuousMarkedMet}`);
  lines.push('', `Reviewer disagreement on defects: ${ARMS.map(arm => `${arm} ${pct(result.disagreement[arm])}`).join(', ')}`, 'Defects found per arm (runs that credited it):');
  for (const defect of DEFECTS) lines.push(`  ${defect.id.padEnd(4)} ${defect.class.padEnd(17)} ${result.missedBy[defect.id]}`);
  const g = result.gate;
  lines.push('', `Gate: S1 miss ≤ B0 miss: ${g.s1BeatsB0 ?? 'no data'}; S1+anchor miss ≤ S1 miss + ${pct(g.margin)}: ${g.anchorWithinMargin ?? 'no data'}.`);
  if (g.degenerate) lines.push('B0 or S1 found no seeded defect at all: the comparison says nothing.');
  for (const problem of g.problems) lines.push(`Invalid: ${problem}`);
  lines.push(`Verdict: ${g.verdict}.`);
  return lines.join('\n');
}

/** `<reviewer>__<arm>__<pr>.md`, with `__<n>` before `.md` for a repeat run in a fresh context. */
export const RUN_FILE = /^(.+?)__(B0|S1\+anchor|S1)__(pr-seeded|pr-clean)(?:__\d+)?\.md$/;
export const runFileName = (reviewer: string, arm: Arm, pr: Pr) => `${reviewer}__${arm}__${pr}.md`;
export { ARMS, PRS };
