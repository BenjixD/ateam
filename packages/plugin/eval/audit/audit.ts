// The phase 1a audit: what the model attested in prose, checked after the fact by code (docs/goals.md, "Audit"). Pure functions over
// what data.ts loads: the specs, the user's messages, the task store and the review reports. No file access, no daemon.
import { blocksAt, hedgeWords, parseSpecs, unitsOf, type ParsedSpec } from './spec';

/** At this many unmet verdicts in a row on one criterion and one PR, the orchestrator stops sending fix rounds and asks the user. */
export const STREAK_CAP = 3;
/** At most this many graded rounds on one PR or report. */
export const ROUND_CAP = 5;
/** Review rounds PR #30 needed, each finding a different real defect: the baseline the harm rule compares with. */
export const PR30_ROUNDS = 4;

/** One thing the audit says about the spec text; `error` makes the audit fail, `warn` is shown. */
export interface Problem { level: 'error' | 'warn'; text: string }

// ---- user messages and spec versions in an orchestrator's timeline ----

export interface TimelineLike { type: string; text?: string; name?: string; detail?: any; [key: string]: unknown }

/** A prompt the plugin queued (a task, a team notice, a permission notice): never the user's own words. */
export const PLUGIN_PROMPT = /^\s*\[(?:task|team|permission|agent-teams)\b/;

export const toolName = (name: string): string => name.replace(/^mcp__paseo__/, '').replace(/^paseo[_.]/, '');

export function userMessages(items: TimelineLike[]): string[] {
  return items.filter(item => item.type === 'user_message' && typeof item.text === 'string' && !PLUGIN_PROMPT.test(item.text)).map(item => item.text!);
}

export type Event = { kind: 'user'; text: string } | { kind: 'spec'; spec: ParsedSpec; source: string };

/** The user's messages and every spec version the orchestrator wrote (each `project_update` that sets a context), in order. */
export function eventsOf(items: TimelineLike[]): Event[] {
  const out: Event[] = [];
  items.forEach((item, index) => {
    if (item.type === 'user_message' && typeof item.text === 'string') {
      if (!PLUGIN_PROMPT.test(item.text)) out.push({ kind: 'user', text: item.text });
    } else if (item.type === 'tool_call' && typeof item.name === 'string' && toolName(item.name) === 'project_update') {
      const context = item.detail?.input?.context;
      if (typeof context === 'string') for (const spec of parseSpecs(context)) out.push({ kind: 'spec', spec, source: `project_update #${index}` });
    }
  });
  return out;
}

// ---- 1. quotes ----

export type QuoteStatus = 'verbatim' | 'near' | 'missing' | 'none';

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
const loose = (text: string) => squash(text).toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\s.,;:!?\u2026"'`]+$/g, '');

/** `verbatim`: a substring of a user message (whitespace collapsed). `near`: only after case, quote style and trailing punctuation are ignored. */
export function verifyQuote(quote: string, messages: string[]): QuoteStatus {
  const q = squash(quote);
  if (!q) return 'none';
  if (messages.some(message => squash(message).includes(q))) return 'verbatim';
  const l = loose(quote);
  return l && messages.some(message => loose(message).includes(l)) ? 'near' : 'missing';
}

export interface QuoteFinding {
  goal: string;
  kind: 'criterion' | 'directive';
  criterion?: string;
  by?: string;
  quote?: string;
  versions: number[];
  status: QuoteStatus;
  hedges: string[];
  problems: Problem[];
}

export function auditQuotes(specs: ParsedSpec[], messages: string[]): QuoteFinding[] {
  const found = new Map<string, QuoteFinding>();
  const add = (spec: ParsedSpec, kind: QuoteFinding['kind'], criterion: string | undefined, by: string | undefined, quote: string | undefined) => {
    const key = [spec.goal, kind, criterion ?? '', quote ?? '', by ?? ''].join('\u0000');
    const known = found.get(key);
    if (known) { if (!known.versions.includes(spec.version)) known.versions.push(spec.version); return; }
    const status = quote ? verifyQuote(quote, messages) : 'none';
    const hedges = quote ? hedgeWords(quote) : [];
    const problems: Problem[] = [];
    const label = kind === 'directive' ? `${spec.goal} directive` : `${spec.goal} ${criterion}`;
    if (kind === 'criterion' && by === 'user' && !quote) problems.push({ level: 'error', text: `${label} is by user but has no quote` });
    if (status === 'missing') problems.push({ level: 'error', text: `${label}: quote is not in any user message: "${quote}"` });
    if (status === 'near') problems.push({ level: 'warn', text: `${label}: quote matches a user message only loosely (case, quote marks or punctuation): "${quote}"` });
    if (kind === 'criterion' && by === 'user' && hedges.length) problems.push({ level: 'warn', text: `${label}: a user quote with a hedge word (${hedges.join(', ')}) should be a draft` });
    found.set(key, { goal: spec.goal, kind, ...(criterion ? { criterion } : {}), ...(by ? { by } : {}), ...(quote ? { quote } : {}), versions: [spec.version], status, hedges, problems });
  };
  for (const spec of specs) {
    for (const directive of spec.directives) add(spec, 'directive', undefined, undefined, directive);
    for (const criterion of spec.criteria) {
      if (criterion.quote || criterion.by === 'user') add(spec, 'criterion', criterion.id, criterion.by, criterion.quote);
    }
  }
  return [...found.values()];
}

// ---- 2. review tasks per PR ----

export interface TaskLite {
  id: string;
  number: number;
  from?: string;
  to?: string;
  state?: string;
  /** Every text in the task: the messages, the artifacts. */
  text: string;
  /** Only what the sender wrote (the first message and any reply of the sender), not what the assignee answered. */
  sent?: string;
  prs: string[];
}

export const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

export interface PrRounds { pr: string; reviewers: Record<string, string[]>; rounds: number; overBaseline: boolean; overCap: boolean }

/** Review tasks (sent to a reviewer) per PR. A round is one task to one reviewer, so the rounds of a PR are the most any reviewer got. */
export function reviewRounds(tasks: TaskLite[], reviewer = /^reviewer/i, baseline = PR30_ROUNDS): PrRounds[] {
  const byPr = new Map<string, Record<string, string[]>>();
  for (const task of tasks) {
    if (!task.to || !reviewer.test(task.to)) continue;
    const pr = task.prs[0] ?? '(no PR named)';
    const reviewers = byPr.get(pr) ?? {};
    (reviewers[task.to] ??= []).push(task.id);
    byPr.set(pr, reviewers);
  }
  return [...byPr].map(([pr, reviewers]) => {
    const rounds = Math.max(...Object.values(reviewers).map(ids => ids.length));
    return { pr, reviewers, rounds, overBaseline: rounds > baseline, overCap: rounds > ROUND_CAP };
  }).sort((a, b) => b.rounds - a.rounds);
}

// ---- 3. the Criteria tables of the reviews, and the streak per criterion ----

export type Verdict = 'met' | 'unmet' | 'unknown' | 'not checkable' | 'n/a';

export interface CriteriaRow { goal: string; id: string; by?: string; check?: string; verdict: Verdict; evidence?: string; redGreen?: string }

export function normaliseVerdict(text: string): Verdict | undefined {
  const t = text.toLowerCase();
  if (/not\s+checkable|unverifiable|not\s+graded/.test(t)) return 'not checkable';
  if (/\bunmet\b|\bfail/.test(t)) return 'unmet';
  if (/\bunknown\b|disagree/.test(t)) return 'unknown';
  if (/\bn\/a\b|not applicable/.test(t)) return 'n/a';
  if (/\bmet\b|\bpass/.test(t)) return 'met';
  return undefined;
}

/** The rows of every Markdown table in a review report that has a verdict column; the goal is the last `G<n>` named above the table. */
export function parseCriteriaTables(report: string): CriteriaRow[] {
  const lines = report.split('\n');
  const rows: CriteriaRow[] = [];
  let goal = 'G?';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim().startsWith('|')) { const g = line.match(/\bG\d+\b/); if (g) goal = g[0]; continue; }
    const cells = (text: string) => text.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
    const head = cells(line).map(cell => cell.toLowerCase());
    const at = (re: RegExp) => head.findIndex(cell => re.test(cell));
    const idAt = at(/^(id|criterion)$/);
    const verdictAt = at(/^verdict$/);
    if (idAt < 0 || verdictAt < 0) { while (i + 1 < lines.length && lines[i + 1]!.trim().startsWith('|')) i++; continue; }
    const byAt = at(/^by$/);
    const checkAt = at(/^check$/);
    const redAt = at(/^red/);
    const evidenceAt = at(/^evidence$/);
    while (i + 1 < lines.length && lines[i + 1]!.trim().startsWith('|')) {
      const row = cells(lines[++i]!);
      const id = row[idAt]?.match(/\bC\d+\b/i)?.[0]?.toUpperCase();
      const verdict = normaliseVerdict(row[verdictAt] ?? '');
      if (!id || !verdict) continue;
      rows.push({ goal, id, ...(byAt >= 0 && row[byAt] ? { by: row[byAt]!.toLowerCase() } : {}), ...(checkAt >= 0 && row[checkAt] ? { check: row[checkAt]!.toLowerCase() } : {}), ...(evidenceAt >= 0 && row[evidenceAt] ? { evidence: row[evidenceAt]! } : {}), ...(redAt >= 0 && row[redAt] ? { redGreen: row[redAt]! } : {}), verdict });
    }
  }
  return rows;
}

export interface Review { taskNumber: number; reviewer: string; artifact: string; rows: CriteriaRow[] }

export interface Streak {
  goal: string;
  criterion: string;
  artifact: string;
  rounds: Verdict[];
  /** The streak now, and the longest one. */
  streak: number;
  max: number;
  capReached: boolean;
  /** Some row of it can block (user, or approved signal): only then does the cap apply. */
  counted: boolean;
}

/** The cap counts only criteria that can block: `user`, or `approved` with a signal check. A draft (a draft signal too) and a row that does not say whose it is never count. */
const countsTowardCap = (row: Pick<CriteriaRow, 'by' | 'check'>) => blocksAt(row.by, row.check);

/**
 * The cap streak per (goal, criterion, artifact), design 4.5: it grows on `unmet` (or `unknown`, a disagreement) of a criterion that
 * can block (user, or approved signal), resets on `met`, and `not checkable` and `n/a` neither grow nor reset it. Round k is each reviewer's k-th review of the
 * artifact; when the reviewers differ, a criterion that can block takes the worse verdict, any other is neutral.
 */
export function criterionStreaks(reviews: Review[]): Streak[] {
  const perReviewer = new Map<string, Review[]>();
  for (const review of [...reviews].sort((a, b) => a.taskNumber - b.taskNumber)) {
    const key = `${review.artifact}\u0000${review.reviewer}`;
    perReviewer.set(key, [...(perReviewer.get(key) ?? []), review]);
  }
  const cells = new Map<string, { goal: string; criterion: string; artifact: string; rounds: Array<Array<CriteriaRow>> }>();
  for (const [key, list] of perReviewer) {
    const artifact = key.split('\u0000')[0]!;
    list.forEach((review, round) => {
      for (const row of review.rows) {
        const id = [artifact, row.goal, row.id].join('\u0000');
        const cell = cells.get(id) ?? { goal: row.goal, criterion: row.id, artifact, rounds: [] };
        (cell.rounds[round] ??= []).push(row);
        cells.set(id, cell);
      }
    });
  }
  return [...cells.values()].map(cell => {
    const rounds: Verdict[] = [];
    let streak = 0;
    let max = 0;
    const counted = cell.rounds.some(rows => rows?.some(countsTowardCap));
    for (const rows of cell.rounds) {
      if (!rows) continue;
      const counted = rows.some(countsTowardCap);
      const verdicts = new Set(rows.map(row => row.verdict));
      let verdict: Verdict = rows[0]!.verdict;
      if (verdicts.size > 1) verdict = counted ? 'unknown' : 'n/a';
      rounds.push(verdict);
      if (verdict === 'met') streak = 0;
      else if ((verdict === 'unmet' || verdict === 'unknown') && counted) max = Math.max(max, ++streak);
    }
    return { goal: cell.goal, criterion: cell.criterion, artifact: cell.artifact, rounds, streak, max, capReached: max >= STREAK_CAP, counted };
  }).sort((a, b) => b.max - a.max);
}

/** Streaks where a round followed three unmet in a row: the cap says to stop and ask the user instead. */
export function capViolations(streaks: Streak[]): string[] {
  const out: string[] = [];
  for (const streak of streaks.filter(entry => entry.counted)) {
    let run = 0;
    for (let i = 0; i < streak.rounds.length; i++) {
      if (run >= STREAK_CAP) { out.push(`${streak.goal} ${streak.criterion} on ${streak.artifact}: round ${i + 1} followed ${STREAK_CAP} unmet`); break; }
      const verdict = streak.rounds[i];
      if (verdict === 'met') run = 0;
      else if (verdict === 'unmet' || verdict === 'unknown') run++;
    }
  }
  return out;
}

/** Graded rounds per artifact: reviews with a Criteria table, the most any one reviewer wrote (at most 5). */
export function gradedRounds(reviews: Review[]): Array<{ artifact: string; rounds: number; overCap: boolean }> {
  const per = new Map<string, Map<string, number>>();
  for (const review of reviews) {
    if (!review.rows.length) continue;
    const reviewers = per.get(review.artifact) ?? new Map<string, number>();
    reviewers.set(review.reviewer, (reviewers.get(review.reviewer) ?? 0) + 1);
    per.set(review.artifact, reviewers);
  }
  return [...per].map(([artifact, reviewers]) => { const rounds = Math.max(...reviewers.values()); return { artifact, rounds, overCap: rounds > ROUND_CAP }; });
}

// ---- 4. what the user did with each spec ----

export type Reaction = 'ok' | 'edit' | 'answer' | 'ignore';

export interface SpecAcceptance {
  goal: string;
  /** The spec'd directive this presentation is (`unitsOf`). Absent: a goal-level entry (a label, or a hand-made one), which stands for every directive of the goal. */
  unit?: string;
  /** The spec as it stood for this presentation: the latest version of the goal before the next directive was attached to it. */
  spec?: ParsedSpec;
  versions: number[];
  reaction: Reaction;
  /** From a counted label in HISTORY.md or PROJECT.md (`Spec G5 reaction: ok`) rather than inferred from the timeline. */
  labelled: boolean;
  /** Fields of the outcome or signal that a later version changed: a climb miss. */
  climbMisses: string[];
  /** The user wrote something that was not a yes and no later version followed: an answer, or chatter; needs a human label. */
  uncertain: boolean;
}

const YES = /\b(yes|yep|yeah|yup|ok|okay|approve[ds]?|go ahead|go for it|do it|sure|lgtm|looks good|sounds good|proceed|confirm(?:ed)?|ship it|let'?s go)\b/i;
const NO = /^\s*(?:no|nope|nah|don'?t|do not|stop|wait|hold on|cancel|not yet)\b/i;
/** A plain yes: short, and says yes (the first message after the hand-over may approve; "yes, and ..." is an edit). */
export const isPlainYes = (text: string): boolean => YES.test(text) && !NO.test(text) && text.trim().split(/\s+/).length <= 6;

const norm = (text: string | undefined) => (text ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.]+$/, '').trim();

/** Climb misses between two versions of one spec: the outcome or the signal the user changed. */
export function climbMissesBetween(before: ParsedSpec, after: ParsedSpec): string[] {
  const out: string[] = [];
  if (norm(before.outcome) !== norm(after.outcome)) out.push('outcome');
  if (norm(before.signal) !== norm(after.signal)) out.push('signal');
  return out;
}

const REACTION_LABEL = /Spec\s+(G\d+)(?:\s+v\d+)?\s+reaction\s*:\s*(ok|edit|answer|ignore)/gi;
const CLIMB_MISS = /climb miss\s*:\s*(outcome|signal|goal text|text)/gi;

/** Labels written by hand or by the orchestrator in HISTORY.md / PROJECT.md. */
export function reactionLabels(text: string): Map<string, Reaction> {
  const out = new Map<string, Reaction>();
  for (const match of text.matchAll(REACTION_LABEL)) out.set(match[1]!.toUpperCase(), match[2]!.toLowerCase() as Reaction);
  return out;
}

/** `climb miss: <field>` written in the text, with the goal on the same line when it names one. */
export function loggedClimbMisses(text: string): Array<{ goal?: string; field: string }> {
  const out: Array<{ goal?: string; field: string }> = [];
  for (const line of text.split('\n')) for (const match of line.matchAll(CLIMB_MISS)) out.push({ ...(line.match(/\bG\d+\b/) ? { goal: line.match(/\bG\d+\b/)![0] } : {}), field: match[1]!.toLowerCase() });
  return out;
}

/**
 * What the user did with each presentation of a spec: one per spec'd directive, not per goal, since a directive attached to an existing
 * goal is presented (and answered) on its own. A presentation is the first project_update that carries its directive; its window runs
 * from the end of that update to the next update that presents a new directive. Within it, the first user message is the reaction: an
 * edit when a later version of the goal followed it, a plain yes is ok, anything else an answer, none is ignore. A label for the goal
 * (`Spec G5 reaction: ok`) overrides the inference for all its presentations.
 */
export function specAcceptance(events: Event[], labels = new Map<string, Reaction>()): SpecAcceptance[] {
  type Presentation = { goal: string; unit: string; at: number; spec: ParsedSpec };
  const presentations: Presentation[] = [];
  const seen = new Set<string>();
  events.forEach((event, at) => {
    if (event.kind !== 'spec') return;
    for (const unit of unitsOf(event.spec)) if (!seen.has(unit)) { seen.add(unit); presentations.push({ goal: event.spec.goal, unit, at, spec: event.spec }); }
  });
  const sourceAt = (index: number) => { const event = events[index]; return event?.kind === 'spec' ? event.source : undefined; };
  return presentations.map((p, n) => {
    let batchEnd = p.at;
    while (sourceAt(batchEnd + 1) !== undefined && sourceAt(batchEnd + 1) === sourceAt(p.at)) batchEnd++;
    const nextAny = presentations.slice(n + 1).find(q => q.at > batchEnd);
    const nextSameGoal = presentations.slice(n + 1).find(q => q.goal === p.goal && q.at > p.at);
    const window = events.slice(batchEnd + 1, nextAny ? nextAny.at : undefined);
    const period = events.slice(p.at + 1, nextSameGoal ? nextSameGoal.at : undefined);
    const versions = [p.spec.version];
    const climbMisses: string[] = [];
    let last = p.spec;
    for (const event of period) {
      if (event.kind !== 'spec' || event.spec.goal !== p.goal || event.spec.version <= last.version) continue;
      for (const field of climbMissesBetween(last, event.spec)) if (!climbMisses.includes(field)) climbMisses.push(field);
      versions.push(event.spec.version);
      last = event.spec;
    }
    const userAt = window.findIndex(event => event.kind === 'user');
    const edited = userAt >= 0 && window.slice(userAt).some(event => event.kind === 'spec' && event.spec.goal === p.goal && event.spec.version > p.spec.version);
    const firstUser = userAt >= 0 ? (window[userAt] as { text: string }).text : undefined;
    const inferred: Reaction = edited ? 'edit' : firstUser === undefined ? 'ignore' : isPlainYes(firstUser) ? 'ok' : 'answer';
    const label = labels.get(p.goal);
    return { goal: p.goal, unit: p.unit, spec: last, versions, reaction: label ?? inferred, labelled: label !== undefined, climbMisses, uncertain: label === undefined && inferred === 'answer' };
  });
}

// ---- the report ----

export const problemsOf = (findings: QuoteFinding[]): Problem[] => findings.flatMap(finding => finding.problems);

export function renderQuotes(findings: QuoteFinding[]): string {
  if (!findings.length) return 'Quotes: no spec with a quote found.';
  const lines = [`Quotes: ${findings.length} checked, ${findings.filter(f => f.status === 'verbatim').length} verbatim, ${findings.filter(f => f.status === 'near').length} near, ${findings.filter(f => f.status === 'missing').length} missing.`];
  for (const finding of findings) {
    const what = finding.kind === 'directive' ? 'directive' : `${finding.criterion} (${finding.by})`;
    lines.push(`  ${finding.status.toUpperCase().padEnd(8)} ${finding.goal} ${what} v${finding.versions.join(',v')}${finding.quote ? `: "${finding.quote}"` : ''}`);
    for (const problem of finding.problems) lines.push(`    ${problem.level === 'error' ? 'ERROR' : 'warn '} ${problem.text}`);
  }
  return lines.join('\n');
}
