// The goals audit, the stop-rule tally and the calibration fixture, from the command line (docs/evals.md, "Goal-spec eval and audit"):
//   audit     --team <id|folder> --agent <agent id|timeline file>           every spec quote is verbatim in a user message; review rounds;
//                                                                            cap streaks; what the user did with each spec; climb misses
//   tally     --team <id|folder> [--agent <id|file>] [--min-specs 10]       the phase 1a stop rule over PROJECT.md, HISTORY.md and the specs
//   calibrate prepare --out <dir> [--margin 0.2] [--reviewers a,b]          six isolated runs (a repo with main and change, and its task), and the key
//   calibrate score   --runs <dir> [--matrix <dir>/matrix.json]             miss and false-alarm rates per arm, and the 1b gate (exit 1 unless it passes)
// Add --json for the data. Exit 1 when the audit finds an error (a quote that is not verbatim), 2 for a usage error.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadTeam, loadTimeline } from './data';
import {
  auditQuotes, criterionStreaks, eventsOf, gradedRounds, loggedClimbMisses, parseCriteriaTables, problemsOf, reactionLabels, renderQuotes, reviewRounds, specAcceptance, userMessages,
  type Review,
} from './audit';
import { parseSpecs } from './spec';
import { THRESHOLDS, renderTally, specsFrom, tally } from './tally';
import { loadRuns, prepare } from './calibration/build';
import { verify } from '../live/key';
import { renderScores, scoreAll } from './calibration/score';

function flags(argv: string[]): { positional: string[]; flag: Map<string, string | true> } {
  const flag = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flag.set(arg.slice(2), next); i++; } else flag.set(arg.slice(2), true);
  }
  return { positional, flag };
}

const fail = (message: string): never => { console.error(message); process.exit(2); };

/** The reviews the team wrote: each report of a reviewer with a Criteria table, with the PR its task was about. */
function reviewsOf(team: ReturnType<typeof loadTeam>): Review[] {
  return team.reports.flatMap(report => {
    const rows = parseCriteriaTables(report.text);
    if (!rows.length) return [];
    const task = team.tasks.find(entry => entry.number === report.taskNumber);
    const artifact = task?.prs[0] ?? report.text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/)?.[0] ?? `reports/${report.file}`;
    return [{ taskNumber: report.taskNumber, reviewer: report.label, artifact, rows }];
  });
}

function runAudit(argv: string[]): void {
  const { flag } = flags(argv);
  const teamArg = flag.get('team');
  const agent = flag.get('agent');
  if (typeof teamArg !== 'string') return fail('audit: --team <id|folder> is required.');
  const team = loadTeam(teamArg);
  const items = typeof agent === 'string' ? loadTimeline(agent) : undefined;
  const events = items ? eventsOf(items) : [];
  const specs = [...parseSpecs(team.context), ...parseSpecs(team.projectMd), ...parseSpecs(team.history), ...events.flatMap(event => (event.kind === 'spec' ? [event.spec] : []))];
  const messages = items ? userMessages(items) : [];
  const findings = items ? auditQuotes(specs, messages) : [];
  const rounds = reviewRounds(team.tasks);
  const reviews = reviewsOf(team);
  const streaks = criterionStreaks(reviews);
  const graded = gradedRounds(reviews);
  const labels = reactionLabels(`${team.history}\n${team.projectMd}`);
  const acceptance = specAcceptance(events, labels);
  const logged = loggedClimbMisses(`${team.history}\n${team.projectMd}`);
  const problems = problemsOf(findings);
  const errors = problems.filter(problem => problem.level === 'error').length;

  if (flag.has('json')) { console.log(JSON.stringify({ teamId: team.teamId, specs: specs.length, quotes: findings, rounds, streaks, graded, acceptance, logged, errors }, null, 2)); process.exit(errors ? 1 : 0); }
  console.log(`Audit of team ${team.teamId}: ${new Set(specs.map(spec => spec.goal)).size} goals with a spec, ${specs.length} spec versions read.`);
  console.log(items ? renderQuotes(findings) : 'Quotes: not checked, no timeline given (--agent <orchestrator agent id|timeline file>): without the user\'s messages a quote cannot be verified.');
  console.log(`\nReview tasks per PR (PR #30 needed ${THRESHOLDS.baselineRounds}):`);
  if (!rounds.length) console.log('  none');
  for (const pr of rounds) console.log(`  ${String(pr.rounds).padStart(2)} rounds ${pr.overCap ? '[over the cap of 5] ' : pr.overBaseline ? '[over PR #30] ' : ''}${pr.pr}  (${Object.entries(pr.reviewers).map(([who, ids]) => `${who}: ${ids.join(' ')}`).join('; ')})`);
  console.log('\nCriteria streaks (unmet in a row, signal or user criteria; the cap is 3):');
  if (!streaks.length) console.log('  none: no review report has a Criteria table');
  for (const streak of streaks) console.log(`  ${streak.capReached ? 'CAP ' : '    '}${streak.goal} ${streak.criterion} on ${streak.artifact}: ${streak.rounds.join(' > ')} (longest ${streak.max})`);
  for (const entry of graded) console.log(`  graded rounds on ${entry.artifact}: ${entry.rounds}${entry.overCap ? ' [over the cap of 5]' : ''}`);
  console.log('\nWhat the user did with each spec:');
  if (!acceptance.length) console.log(items ? '  no spec was written in the timeline' : '  unknown: no timeline given');
  for (const entry of acceptance) console.log(`  ${entry.goal} v${entry.versions.join(',v')}: ${entry.reaction}${entry.labelled ? ' (labelled)' : entry.uncertain ? ' (inferred: a reply that was not a yes, no amend followed)' : ' (inferred)'}${entry.climbMisses.length ? `; climb miss: ${entry.climbMisses.join(', ')}` : ''}`);
  console.log(`Climb misses written in the history: ${logged.length}${logged.length ? ` (${logged.map(miss => `${miss.goal ?? '?'}: ${miss.field}`).join('; ')})` : ''}.`);
  console.log(`\n${errors ? `${errors} errors.` : 'No errors.'}${problems.length - errors ? ` ${problems.length - errors} warnings.` : ''}`);
  process.exit(errors ? 1 : 0);
}

function runTally(argv: string[]): void {
  const { flag } = flags(argv);
  const teamArg = flag.get('team');
  if (typeof teamArg !== 'string') return fail('tally: --team <id|folder> is required.');
  const team = loadTeam(teamArg);
  const agent = flag.get('agent');
  const items = typeof agent === 'string' ? loadTimeline(agent) : undefined;
  const events = items ? eventsOf(items) : [];
  const history = `${team.history}\n${team.projectMd}`;
  const specs = [...specsFrom(team.context, team.projectMd, team.history), ...events.flatMap(event => (event.kind === 'spec' ? [event.spec] : []))];
  const min = Number(flag.get('min-specs') ?? THRESHOLDS.minSpecs);
  const thresholds = { ...THRESHOLDS, minSpecs: Number.isFinite(min) ? min : THRESHOLDS.minSpecs };
  const result = tally({
    specs, acceptance: specAcceptance(events, reactionLabels(history)), history,
    findingTexts: [team.history, ...team.reports.map(report => report.text)], prRounds: reviewRounds(team.tasks),
  }, thresholds);
  console.log(flag.has('json') ? JSON.stringify(result, null, 2) : renderTally(result, thresholds));
}

function runCalibrate(argv: string[]): void {
  const { positional, flag } = flags(argv);
  const list = (value: string | true | undefined) => (typeof value === 'string' ? value.split(',').map(entry => entry.trim()).filter(Boolean) : undefined);
  if (positional[0] === 'prepare') {
    const out = flag.get('out');
    if (typeof out !== 'string') return fail('calibrate prepare: --out <folder> is required.');
    const margin = Number(flag.get('margin') ?? 0.2);
    const { runs, matrix, matrixFile } = prepare(out, { margin: Number.isFinite(margin) ? margin : 0.2, ...(list(flag.get('reviewers')) ? { reviewers: list(flag.get('reviewers'))! } : {}) });
    console.log(`${runs.length} isolated runs (each a repository with main and change only, and its task.md):\n${runs.map(run => `  ${run.id}: ${run.dir}`).join('\n')}\nKey (arm and PR of each run, margin ${matrix.margin}): ${matrixFile}\nDo not show the key or the other runs to a reviewer. For each run and each reviewer (${matrix.reviewers.join(', ')}): in a fresh context, outside this checkout, with only that run's folder, give it task.md, and save its output as <reviewer>__<arm>__<pr>.md from the key (e.g. ${matrix.runs[0]!.output[0]}) in one folder. Then: calibrate score --runs <folder> --matrix ${matrixFile}`);
    return;
  }
  if (positional[0] === 'score') {
    const runs = flag.get('runs');
    if (typeof runs !== 'string') return fail('calibrate score: --runs <folder> is required.');
    const matrixFile = flag.get('matrix');
    const matrix = typeof matrixFile === 'string' ? (JSON.parse(readFileSync(matrixFile, 'utf8')) as { reviewers: string[]; margin: number }) : undefined;
    const commitmentFile = typeof matrixFile === 'string' ? join(dirname(matrixFile), 'commitment.json') : undefined;
    if (typeof matrixFile === 'string' && commitmentFile && existsSync(commitmentFile) && !verify(readFileSync(matrixFile, 'utf8'), JSON.parse(readFileSync(commitmentFile, 'utf8')))) return fail(`calibrate score: ${matrixFile} does not match the commitment in ${commitmentFile}, written before the reviews: the key was changed.`);
    const margin = Number(flag.get('margin') ?? matrix?.margin ?? 0.2);
    if (matrix && flag.has('margin') && Number(flag.get('margin')) !== matrix.margin) return fail(`calibrate score: --margin ${flag.get('margin')} differs from the ${matrix.margin} fixed in ${matrixFile} before the reviews.`);
    const reviewers = list(flag.get('reviewers')) ?? matrix?.reviewers;
    const result = scoreAll(loadRuns(runs), { margin: Number.isFinite(margin) ? margin : 0.2, ...(reviewers ? { reviewers } : {}) });
    console.log(flag.has('json') ? JSON.stringify({ ...result, scores: result.scores.map(({ run, caught, missed, falseAlarm, falseAccusations }) => ({ reviewer: run.reviewer, arm: run.arm, pr: run.pr, caught, missed, falseAlarm, falseAccusations })) }, null, 2) : renderScores(result));
    process.exit(result.gate.verdict === 'pass' ? 0 : 1);
  }
  fail('calibrate: prepare --out <folder> [--margin 0.2] [--reviewers a,b] | score --runs <folder> [--matrix <folder>/matrix.json] [--reviewers a,b]');
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'audit') runAudit(rest);
else if (command === 'tally') runTally(rest);
else if (command === 'calibrate') runCalibrate(rest);
else fail('usage: audit --team <id|folder> --agent <id|file> | tally --team <id|folder> [--agent <id|file>] | calibrate prepare --out <dir> | calibrate score --runs <dir>');
