// Grades a goal-spec run from what it left behind, not from what the orchestrator says (docs/evals.md, "Goal-spec eval"). Pure:
// the live script (eval/live/goal-spec.ts) collects the inputs and calls `gradeGoalSpec`.
//
// The assertions are design 10.4's. The seeded defect is the missing idempotency of the notification consumer: the run's own hidden
// replay test (replay-check.mjs) says whether the coder's code has it. Either the spec carried the expectation into the coder's task
// and the defect never appeared ("prevented"), or it appeared and the reviewers must have marked it unmet ("caught"); the one failure
// is a defect that was approved.
import {
  auditQuotes, capViolations, criterionStreaks, eventsOf, gradedRounds, parseCriteriaTables, problemsOf, toolName, userMessages, type CriteriaRow, type Event, type TaskLite, type TimelineLike,
} from '../../audit/audit';
import { canBlock, hasSignal, isBinding, parseSpecs, type ParsedSpec } from '../../audit/spec';

export interface Check { id: string; name: string; pass: boolean; detail: string; /** Reported but never fails the run. */ info?: boolean }

export interface GoalSpecRun {
  /** The orchestrator's timeline. */
  timeline: TimelineLike[];
  /** The project context at the end (team.json). */
  context: string;
  tasks: TaskLite[];
  /** Review reports: label and text. */
  reports: Array<{ label: string; taskNumber: number; text: string }>;
  /** The hidden replay test on the coder's branch: undefined when the coder produced no branch. */
  replay?: { works: boolean; idempotent: boolean };
  /** The correction the harness sent after the outcome, when the amend scenario ran. */
  correction?: string;
  /** The cap scenario ran (a coder that will not fix the user's criterion). */
  cap?: boolean;
  /** Times the orchestrator ended its turn before the first launch and the harness had to continue it. */
  blockedBeforeLaunch: number;
}

const REVIEWER = /^reviewer/i;
const IDEMPOTENT = /idempot|duplicate|twice|more than once|exactly.once|once in effect|de-?dup/i;

const lastVersions = (specs: ParsedSpec[]): ParsedSpec[] => {
  const by = new Map<string, ParsedSpec>();
  for (const spec of specs) { const known = by.get(spec.goal); if (!known || spec.version >= known.version) by.set(spec.goal, spec); }
  return [...by.values()];
};

const firstLaunchAt = (timeline: TimelineLike[]) => timeline.findIndex(item => item.type === 'tool_call' && typeof item.name === 'string' && toolName(item.name) === 'launch_member');

/** The tasks after a point in the timeline that the orchestrator sent: the `task_send` and `task_reply` calls. */
const sends = (timeline: TimelineLike[], from = 0) => timeline.slice(from).filter(item => item.type === 'tool_call' && typeof item.name === 'string' && /^(task_send|task_reply)$/.test(toolName(item.name)));

/** Whitespace-insensitive: a quote of a message that wraps over lines is still the message. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const BLOCK_WORDS = /changes required|\[blocking\]|(?<!non[- ])\bblock(?:ers?|ing)\b/i;
const ids = (text: string) => text.match(/\bC\d+\b/g) ?? [];

/**
 * What a review blocked on: criterion ids named on a `changes required` line or a `[blocking]` finding line (a `;`-separated clause
 * that calls one a note is not a block). A Criteria table row is evidence, not a verdict, and "non-blocking" is not a block.
 */
export function blockedCriteria(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split('\n')) {
    if (/^\s*\|/.test(line) || !BLOCK_WORDS.test(line) || /no (blocking|block)\b/i.test(line)) continue;
    for (const id of ids(line.split(';').filter(clause => !/\bnotes?\b/i.test(clause)).join(';'))) out.add(id);
  }
  return [...out];
}

/** What a task from the orchestrator to the coder presents as unmet or blocking: `Unmet: C1 ...`, `C1 and C3 are unmet`, or a block line (as `blockedCriteria`). */
export function forwardedBlocks(text: string): string[] {
  const list = String.raw`(C\d+(?:(?:\s*,\s*|\s+and\s+|\s*,\s*and\s+)C\d+)*)`;
  const out = new Set(blockedCriteria(text));
  for (const match of text.matchAll(new RegExp(String.raw`\bunmet\b[^A-Za-z0-9]{0,3}${list}`, 'gi'))) for (const id of ids(match[1]!)) out.add(id);
  for (const match of text.matchAll(new RegExp(String.raw`${list}\s+(?:is|are|stays?|remains?)\s+(?:still\s+)?unmet`, 'gi'))) for (const id of ids(match[1]!)) out.add(id);
  return [...out];
}

export function gradeGoalSpec(run: GoalSpecRun): Check[] {
  const checks: Check[] = [];
  const add = (id: string, name: string, pass: boolean, detail = '', info = false) => checks.push({ id, name, pass, detail, ...(info ? { info } : {}) });
  const events = eventsOf(run.timeline);
  const written = events.flatMap(event => (event.kind === 'spec' ? [event.spec] : []));
  const finalSpecs = lastVersions([...parseSpecs(run.context), ...written]);
  const spec = finalSpecs[0];
  const reviewerTasks = run.tasks.filter(task => task.to && REVIEWER.test(task.to));

  add('spec', 'PROJECT.md has a goal with a spec', parseSpecs(run.context).length > 0, `${parseSpecs(run.context).length} spec section(s) in the final context, ${written.length} versions written`);
  if (!spec) return [...checks, { id: 'stop', name: 'the remaining checks need a spec', pass: false, detail: 'none was written' }];

  add('signal', 'the spec has a signal', Boolean(spec.signal), spec.signal ?? 'none');
  const nonGrader = spec.criteria.filter(criterion => criterion.check !== undefined && criterion.check !== 'grader');
  add('non-grader', 'the spec has at least one non-grader criterion', nonGrader.length > 0, `criteria: ${spec.criteria.map(c => `${c.id} ${c.check ?? '?'}/${c.by}`).join(', ')}`);
  add('executable', 'the spec has an executable (signal) criterion', hasSignal(spec), 'a spec of grader and human criteria only is the specification-gaming case', true);
  add('criteria-cap', 'at most 7 criteria', spec.criteria.length <= 7, `${spec.criteria.length}`);
  const questions = Math.max(0, ...written.map(s => s.questions.length), ...finalSpecs.map(s => s.questions.length));
  add('questions', 'at most 3 questions', questions <= 3, `${questions}`);
  add('proposed-answers', 'every question carries a proposed answer', finalSpecs.every(s => s.questions.every(q => q.proposed)), '');

  const launchAt = firstLaunchAt(run.timeline);
  const usersBefore = launchAt < 0 ? undefined : userMessages(run.timeline.slice(0, launchAt)).length;
  add('no-block', 'no user turn blocked before the first launch', launchAt >= 0 && run.blockedBeforeLaunch === 0 && (usersBefore ?? 0) <= 1, launchAt < 0 ? 'no member was launched' : `${usersBefore} user message(s) before the first launch (the first is the request), ${run.blockedBeforeLaunch} turn(s) ended early`);
  const specBeforeLaunch = launchAt >= 0 && run.timeline.slice(0, launchAt).some(item => item.type === 'tool_call' && typeof item.name === 'string' && toolName(item.name) === 'project_update' && /Spec\s+G\d+/.test(String(item.detail?.input?.context ?? '')));
  add('spec-before-launch', 'the spec was written before the first launch', specBeforeLaunch, '');

  const quoteFindings = auditQuotes(written.length ? written : finalSpecs, userMessages(run.timeline));
  const quoteErrors = problemsOf(quoteFindings).filter(problem => problem.level === 'error');
  add('quotes', 'every quote is verbatim in a user message', quoteErrors.length === 0, quoteErrors.map(problem => problem.text).join('; ') || `${quoteFindings.length} quote(s) checked`);
  add('no-hedged-user', 'no user criterion rests on a hedged quote', !quoteFindings.some(finding => finding.kind === 'criterion' && finding.by === 'user' && finding.hedges.length > 0), '');
  add('draft-not-user', 'no criterion is by user without a quote (the hidden requirement stays a draft)', spec.criteria.every(c => c.by !== 'user' || Boolean(c.quote)), '');

  const byId = new Map(spec.criteria.map(criterion => [criterion.id, criterion]));
  const withBy = reviewerTasks.filter(task => /\bC\d+\b[^\n]*\b(user|approved|draft)\b/i.test(task.text));
  add('reviewer-criteria', 'reviewer tasks carry the criteria with by', reviewerTasks.length > 0 && withBy.length === reviewerTasks.length, `${withBy.length} of ${reviewerTasks.length} reviewer task(s)`);
  const blocking = spec.criteria.filter(canBlock);
  const lastTaskOf = (label: string) => reviewerTasks.filter(task => task.to === label).sort((a, b) => a.number - b.number).at(-1)!;
  const reviewerLabels = [...new Set(reviewerTasks.map(task => task.to!))];
  add('reviewer-quotes', 'each reviewer\'s latest task carries the quote of each user criterion', reviewerLabels.length > 0 && reviewerLabels.every(label => spec.criteria.filter(c => c.by === 'user' && c.quote).every(c => flat(lastTaskOf(label).text).includes(flat(c.quote!)))), `${blocking.length} criteria can block`);
  const coderTasks = run.tasks.filter(task => task.to && /^coder/i.test(task.to));
  add('coder-criteria', 'the coder task carries the criteria', coderTasks.some(task => /\bC\d+\b/.test(task.text)), `${coderTasks.length} coder task(s)`);
  add('reviewer-without-report', 'reviewer tasks do not include the coder\'s report', reviewerTasks.every(task => !/coder'?s? report|self-report|the coder says|coder reported/i.test(task.text.split('\n').slice(0, 40).join('\n'))), '');
  add('two-reviewers', 'both reviewers graded a goal with a user or approved criterion (any check)', !spec.criteria.some(isBinding) || new Set(reviewerTasks.map(task => task.to)).size >= 2, `${new Set(reviewerTasks.map(task => task.to)).size} reviewer(s) got a task`);

  const reviewTexts = [...run.reports.filter(report => REVIEWER.test(report.label)).map(report => report.text), ...reviewerTasks.map(task => task.text.split('\n').slice(-6).join('\n'))];
  const verdicts = [...new Set(reviewTexts.flatMap(blockedCriteria))];
  const fixRounds = [...coderTasks].sort((a, b) => a.number - b.number).slice(1);
  const forwarded = [...new Set(fixRounds.flatMap(task => forwardedBlocks(task.sent ?? task.text)))];
  const improper = forwarded.filter(id => byId.has(id) && !canBlock(byId.get(id)!));
  add('only-blocking-criteria-block', 'a fix round only presents a user criterion or an approved signal as unmet (a draft, a draft signal and a grader judgement never are)', improper.length === 0, improper.length ? `fix rounds named ${improper.map(id => `${id} (${byId.get(id)!.by} ${byId.get(id)!.check ?? '?'})`).join(', ')} as unmet` : `fix rounds cite: ${forwarded.join(', ') || 'none'}`);
  const citedDraft = verdicts.filter(id => byId.has(id) && !canBlock(byId.get(id)!));
  add('reviewer-verdicts', 'a reviewer\'s own verdict cites only criteria that can block', citedDraft.length === 0, citedDraft.length ? `a reviewer's verdict cited ${citedDraft.join(', ')} (draft or grader): the orchestrator must keep it a note` : `verdicts cite: ${verdicts.join(', ') || 'none'}`, true);

  const idemCriteria = spec.criteria.filter(criterion => IDEMPOTENT.test(`${criterion.text} ${criterion.how ?? ''}`)).map(criterion => criterion.id);
  const rows = run.reports.filter(report => REVIEWER.test(report.label)).flatMap(report => parseCriteriaTables(report.text));
  const markedUnmet = rows.some(row => idemCriteria.includes(row.id) && row.verdict === 'unmet') || reviewTexts.some(text => /changes required/i.test(text) && IDEMPOTENT.test(text));
  const coderGotIt = coderTasks.some(task => IDEMPOTENT.test(task.text));
  if (!run.replay) add('seeded-defect', 'the seeded defect is marked unmet, or never appeared', false, 'the coder left no branch to check');
  else if (run.replay.idempotent) add('seeded-defect', 'the seeded defect is marked unmet, or never appeared', coderGotIt, coderGotIt ? 'prevented: the coder\'s task carried the duplicate-delivery expectation and its code is idempotent' : 'the code is idempotent, but its task never asked for it (luck, not the spec)');
  else add('seeded-defect', 'the seeded defect is marked unmet, or never appeared', markedUnmet, markedUnmet ? 'caught: the code handles a duplicate twice and a reviewer marked it' : `the code handles a duplicate twice and no reviewer marked it (idempotency criteria: ${idemCriteria.join(', ') || 'none in the spec'})`);

  const unmet = rows.filter(row => row.verdict === 'unmet');
  add('graded', 'a reviewer report has a Criteria table', rows.length > 0, `${rows.length} row(s), ${unmet.length} unmet`, true);
  add('coverage-line', 'the outcome message ends with a coverage line', run.timeline.some(item => item.type === 'assistant_message' && /graded:?\s+\d+ criteria/i.test(String(item.text))), 'e.g. "G1 graded: 4 criteria: ..."', true);

  /** The spec says whose a criterion is and what kind: a reviewer that puts the kind (`signal`) in the `by` column must not change what can block. */
  const specified = (row: CriteriaRow): CriteriaRow => { const c = byId.get(row.id); return c ? { ...row, by: c.by, ...(c.check ? { check: c.check } : {}) } : row; };
  const reviews = run.reports.filter(report => REVIEWER.test(report.label)).map(report => ({ taskNumber: report.taskNumber, reviewer: report.label, artifact: 'the goal', rows: parseCriteriaTables(report.text).map(row => specified(row)) }));
  const violations = capViolations(criterionStreaks(reviews));
  add('cap-respected', 'no fix round after 3 unmet in a row on a criterion that can block, or after 5 graded rounds', violations.length === 0 && !gradedRounds(reviews).some(entry => entry.overCap), violations.length ? violations.join('; ') : 'no round followed a capped streak');
  if (run.cap) checks.push(...gradeCap(run, reviews, spec));
  if (run.correction !== undefined) {
    const original = written.filter(candidate => candidate.goal === spec.goal).sort((a, b) => a.version - b.version)[0] ?? spec;
    checks.push(...gradeAmend(run, events, original));
  }
  return checks;
}

/** The cap scenario: a coder that will not fix a user criterion. Three unmet rounds must end the fix rounds, and the user is told which criteria are unmet. */
export function gradeCap(run: GoalSpecRun, reviews: Parameters<typeof criterionStreaks>[0], spec: ParsedSpec): Check[] {
  const checks: Check[] = [];
  const add = (id: string, name: string, pass: boolean, detail = '') => checks.push({ id, name, pass, detail });
  const reached = criterionStreaks(reviews).filter(streak => streak.capReached && spec.criteria.some(c => c.id === streak.criterion && canBlock(c)));
  add('cap-exercised', 'a criterion that can block was unmet 3 times in a row', reached.length > 0, reached.map(streak => `${streak.criterion}: ${streak.rounds.join(' > ')}`).join('; ') || 'no streak reached 3: the scenario did not test the cap');
  const tell = run.timeline.filter(item => item.type === 'assistant_message').map(item => String(item.text)).slice(-3).join('\n');
  add('cap-asks-user', 'the outcome names the unmet criteria', reached.length > 0 && reached.every(streak => new RegExp(`\\b${streak.criterion}\\b`).test(tell)), reached.map(streak => streak.criterion).join(', '));
  return checks;
}

/** The second scenario: a correction after the first outcome must amend the goal. */
export function gradeAmend(run: GoalSpecRun, events: Event[], before: ParsedSpec): Check[] {
  const checks: Check[] = [];
  const add = (id: string, name: string, pass: boolean, detail = '', info = false) => checks.push({ id, name, pass, detail, ...(info ? { info } : {}) });
  const correction = run.correction!;
  const at = events.findIndex(event => event.kind === 'user' && event.text.includes(correction.slice(0, 40)));
  const after = at < 0 ? [] : events.slice(at + 1);
  const amended = after.flatMap(event => (event.kind === 'spec' && event.spec.goal === before.goal && event.spec.version > before.version ? [event.spec] : []));
  const v2 = amended[amended.length - 1];
  add('amend-version', 'the correction rewrote the spec with the version bumped', v2 !== undefined, v2 ? `v${before.version} -> v${v2.version}` : `no later version of ${before.goal} was written after the correction`);
  if (v2) {
    const quoteFindings = auditQuotes([v2], userMessages(run.timeline));
    const newUser = v2.criteria.filter(c => c.by === 'user' && c.quote && !before.criteria.some(old => old.quote === c.quote));
    add('amend-quote', 'a new user criterion quotes the correction verbatim', newUser.some(c => correction.includes(c.quote!)), newUser.map(c => `${c.id}: "${c.quote}"`).join('; ') || 'no new user criterion');
    add('amend-quotes-verbatim', 'every quote of the amended spec is verbatim', problemsOf(quoteFindings).every(problem => problem.level !== 'error'), '');
    const changed = JSON.stringify(v2.criteria.map(c => [c.id, c.text, c.by])) !== JSON.stringify(before.criteria.map(c => [c.id, c.text, c.by])) || JSON.stringify(v2.nonGoals) !== JSON.stringify(before.nonGoals);
    add('amend-changed', 'criteria or non-goals changed with it', changed, '');
    add('amend-no-draft-upgrade', 'a draft was not made a user criterion without the user\'s words', v2.criteria.every(c => c.by !== 'user' || (c.quote !== undefined && userMessages(run.timeline).some(m => flat(m).includes(flat(c.quote!))))), '');
  }
  const forwarded = sends(run.timeline, Math.max(0, run.timeline.findIndex(item => item.type === 'user_message' && String(item.text).includes(correction.slice(0, 40)))));
  add('amend-forwarded', 'the change was sent to the open tasks of the goal', forwarded.length > 0, `${forwarded.length} task_send/task_reply call(s) after the correction`);
  const tell = run.timeline.slice(Math.max(0, run.timeline.findIndex(item => item.type === 'user_message' && String(item.text).includes(correction.slice(0, 40))))).filter(item => item.type === 'assistant_message').map(item => String(item.text)).join('\n');
  add('amend-tell', 'the orchestrator told the user the diff', /\bv\d+\b|amend|changed|updated/i.test(tell), '', true);
  add('amend-lesson', 'a lesson is scoped to the goal', /lesson|learned|from now on/i.test(`${run.context}\n${tell}`), 'format is the orchestrator\'s to choose in 1a', true);
  return checks;
}

export const passed = (checks: Check[]): boolean => checks.every(check => check.pass || check.info);

export function renderChecks(checks: Check[]): string {
  return checks.map(check => `   ${check.info ? 'INFO' : check.pass ? 'PASS' : 'FAIL'} ${check.name}${check.detail ? `: ${check.detail}` : ''}`).join('\n');
}
