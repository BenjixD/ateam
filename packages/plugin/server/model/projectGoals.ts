// The goal side of the project: a spec per goal, a question queue per goal, and the project's memory (answers, preferences, lessons,
// glossary). Pure, no file access: the records live in team.json and the files (goals/G<n>.md, project/memory.md) are rendered from
// them (team/projectFiles.ts). Every rule here counts records, never what the orchestrator meant: the gates are numbers and keys.
import { createHash } from 'node:crypto';
import { ASCERTAIN_KINDS, QUESTION_KEYS } from './types';
import { directiveSpan, parseSpecs } from './specParse';
import type { AscertainKind, GoalFile, GoalSpec, GoalQuestion, MemoryEntry, MemorySection, Project, QuestionCost, QuestionKey } from './types';

export interface GoalOp {
  id: string;
  spec: string;
  version: number;
  /** The user's whole message, exactly as the spec's `Directive: "..."` holds it. */
  directive?: string;
}

/** What a spec writes in place of the directive it already stored: `Directive: "{directive}"`. As the start of the `directive` field it stands for the stored words: the new ones follow it. */
const DIRECTIVE_TOKEN = '{directive}';
const DIRECTIVE_REF = /(Directives?\s*:\**\s*["\u201c])\{directive\}(["\u201d])/i;

/** The spec as members read it: the stored directive put back where the spec refers to it (a spec that copies it is as it was written). */
export function specTextOf(spec: { text: string; directive?: string }): string {
  return spec.directive === undefined ? spec.text : spec.text.replace(DIRECTIVE_REF, (_all, open: string, close: string) => open + spec.directive + close);
}
/** A revision of a goal's ascertained directive. `kind` says what moved it and `ref` which one (see `AscertainedRevision`). */
export interface AscertainOp {
  goal: string;
  text: string;
  implied?: string[];
  kind: AscertainKind;
  ref?: string;
  quote?: string;
  note?: string;
}
export interface AskOp {
  goal: string;
  key: QuestionKey;
  text: string;
  proposed: string;
  cost: QuestionCost;
  needAt?: string;
}
/** `key` is the question's key, or its id (`Q3`) when a goal has several `other` questions. */
export interface AskedOp {
  goal: string;
  key: string;
}
export interface CloseOp {
  goal: string;
  key: string;
  status: 'answered' | 'assumed' | 'dropped';
  answer?: string;
  quote?: string;
  /** Of the answer, once it is in the memory: the whole project (the default) or only this goal. */
  scope?: 'goal' | 'project';
}
export interface NoteOp {
  section: MemorySection;
  text: string;
  quote?: string;
  goal?: string;
  key?: string;
  scope: 'goal' | 'project';
}
export interface ForgetOp {
  section: MemorySection;
  id: string;
}
/** The user's decision on a revision that waits for their yes: `confirm` applies it, `drop` throws it away. */
export interface AscertainDecision {
  goal: string;
  decision: 'confirm' | 'drop';
}
export interface GoalOps {
  goal?: GoalOp;
  ascertain?: AscertainOp[];
  ascertainPending?: AscertainDecision[];
  ask?: AskOp[];
  asked?: AskedOp[];
  close?: CloseOp[];
  note?: NoteOp[];
  forget?: ForgetOp[];
}

export const LIMITS = {
  spec: 4_000,
  criteria: 7,
  ascertained: 1_500,
  implied: 7,
  impliedItem: 120,
  revisions: 20,
  ref: 120,
  note: 200,
  queue: 12,
  openPerGoal: 5,
  askedPerCall: 3,
  askedUnansweredProject: 8,
  askedPerGoal: 7,
  /** At most this many calls that mark questions asked, in this many reads. */
  pauses: 3,
  pauseWindow: 10,
  /** Reads after which a question asked and not closed is taken as assumed. */
  autoAssume: 2,
  /** Goals after which an answer that was not carried leaves the always-read set. */
  expireGoals: 5,
  question: 300,
  needAt: 120,
  quote: 300,
  entries: { answers: 40, preferences: 20, lessons: 30, glossary: 30 } as Record<MemorySection, number>,
  chars: { answers: 300, preferences: 200, lessons: 300, glossary: 200 } as Record<MemorySection, number>,
} as const;

export const MEMORY_SECTIONS: MemorySection[] = ['answers', 'preferences', 'lessons', 'glossary'];
const PREFIX: Record<MemorySection, string> = { answers: 'A', preferences: 'P', lessons: 'L', glossary: 'W' };

/** A question was asked that the memory already answers: the error says what the answer is, and the tool counts the answer as carried. */
export class AnswerKnown extends Error {
  constructor(message: string, readonly entryId: string) {
    super(message);
  }
}

const numberOf = (id: string): number => Number(id.slice(1)) || 0;

/** The number of the newest goal: what "5 goals ago" counts from. */
const latestGoal = (project: Project): number => project.goals.reduce((max, goal) => Math.max(max, numberOf(goal.id)), 0);

const normalise = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 80);

/** Which question it is: a vocabulary key is its own identity, an `other` is its text. */
const questionId = (key: string, text: string): string => (key === 'other' ? `other:${normalise(text)}` : key);

/** 8 hex digits (FNV-1a) of a spec: a retry after a rejected version says which spec it saw. */
export function specHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

const cap = (text: string | undefined, what: string, max: number, required = true): string => {
  const out = (text ?? '').trim();
  if (!out && required) throw new Error(`${what}: give some text.`);
  if (out.length > max) throw new Error(`${what}: at most ${max} characters (it has ${out.length}).`);
  return out;
};

/** Whether the project has anything beyond the one-liners: a spec, a question or a memory entry. Only then does a read tick the turn clock. */
export const usesFiles = (project: Project | undefined): boolean => !!project && (project.goalFiles !== undefined || project.memory !== undefined);

export function goalFileOf(project: Project, id: string): GoalFile | undefined {
  return project.goalFiles?.[id.toUpperCase()];
}

const fileFor = (project: Project, id: string): GoalFile => {
  project.goalFiles ??= {};
  return (project.goalFiles[id] ??= { questions: [] });
};

/** The goal a field names (`G2`, any case), or `new` for the goal added by the same call. */
function goalRef(project: Project, ref: string, added: string[], what: string): string {
  const id = ref.trim().toLowerCase() === 'new' ? added[added.length - 1] : ref.trim().toUpperCase();
  if (!id) throw new Error(`${what}: "new" names the goal added in the same call, and there is none.`);
  if (!project.goals.some(goal => goal.id === id)) throw new Error(`${what}: no goal ${id}.`);
  return id;
}

/** The question of a goal a call names, by key or by id; says when it is ambiguous. */
function questionOf(file: GoalFile, goal: string, key: string, what: string): GoalQuestion {
  const byId = /^Q\d+$/i.test(key.trim());
  const found = file.questions.filter(q => (byId ? q.id === key.trim().toUpperCase() : q.key === key.trim()));
  if (found.length === 0) throw new Error(`${what}: ${goal} has no question ${key}.`);
  if (found.length > 1) throw new Error(`${what}: ${goal} has ${found.length} "${key}" questions (${found.map(q => q.id).join(', ')}): name one by its id.`);
  return found[0];
}

const isOpen = (q: GoalQuestion) => q.status === 'open' || q.status === 'asked';
const today = (at: string) => at.slice(0, 10);

const entryScopeOk = (entry: MemoryEntry, goal: string) => entry.scope === 'project' || entry.goal === goal;

/** Whether the project carries an answer to `qid` for `goal` that is still in scope. */
function knownAnswer(project: Project, qid: string, goal: string): MemoryEntry | undefined {
  const latest = latestGoal(project);
  return project.memory?.entries.find(e => e.section === 'answers' && e.qid === qid && entryScopeOk(e, goal) && latest - e.usedGoal < LIMITS.expireGoals);
}

const memoryOf = (project: Project): MemoryEntry[] => (project.memory ??= { entries: [] }).entries;

function nextEntryId(entries: MemoryEntry[], section: MemorySection): string {
  return `${PREFIX[section]}${entries.filter(e => e.section === section).reduce((max, e) => Math.max(max, numberOf(e.id)), 0) + 1}`;
}

function addEntry(project: Project, entry: Omit<MemoryEntry, 'id' | 'usedGoal' | 'at'>, at: string, did: string[]): void {
  const entries = memoryOf(project);
  const same = entries.find(e => e.section === entry.section && e.text.toLowerCase() === entry.text.toLowerCase() && (e.goal ?? '') === (entry.goal ?? ''));
  if (same) {
    same.usedGoal = latestGoal(project);
    if (entry.links?.length) same.links = [...new Set([...(same.links ?? []), ...entry.links])];
    did.push(`${same.id} already noted`);
    return;
  }
  const inSection = entries.filter(e => e.section === entry.section);
  if (inSection.length >= LIMITS.entries[entry.section]) {
    if (entry.section !== 'answers') throw new Error(`note ${entry.section}: ${LIMITS.entries[entry.section]} entries is the most; forget one first (forget: [{ section, id }]).`);
    const oldest = inSection.reduce((a, b) => (b.usedGoal < a.usedGoal || (b.usedGoal === a.usedGoal && numberOf(b.id) < numberOf(a.id)) ? b : a));
    entries.splice(entries.indexOf(oldest), 1);
    did.push(`dropped the oldest answer ${oldest.id}`);
  }
  const id = nextEntryId(entries, entry.section);
  entries.push({ ...entry, id, at, usedGoal: latestGoal(project) });
  did.push(`noted ${id}`);
}

/** Whether an entry is still carried: an answer not used for 5 goals is out (shown as an assumption), the rest stay. */
export const inScope = (project: Project, entry: MemoryEntry): boolean => entry.section !== 'answers' || latestGoal(project) - entry.usedGoal < LIMITS.expireGoals;

/** Removes a goal's spec and questions with the goal. Its answers stay in the memory. */
export function dropGoalFile(project: Project, id: string): void {
  if (project.goalFiles) delete project.goalFiles[id.toUpperCase()];
}

/** The turn clock: one read of the project. Questions asked and not closed after two further reads become assumed; says which. */
export function tickRead(project: Project, at: string): string[] {
  if (!usesFiles(project)) return [];
  project.reads = (project.reads ?? 0) + 1;
  const did: string[] = [];
  for (const [id, file] of Object.entries(project.goalFiles ?? {})) {
    for (const q of file.questions) {
      if (q.status === 'asked' && q.askedRead !== undefined && project.reads - q.askedRead >= LIMITS.autoAssume) {
        q.status = 'assumed';
        q.closedAt = at;
        q.auto = true;
        did.push(`${id} ${q.id} (${q.key}) assumed: not answered in ${LIMITS.autoAssume} turns, so "${q.proposed}" stands`);
      }
    }
  }
  return did;
}

const CRITERION = /\bC(\d+)\s*\[/g;

/** The directive the writer gives must be the spec's own `Directive: "..."`, character for character (and so can be found by its text, not by its quote marks). */
function checkedDirective(id: string, spec: string, directive: string): string {
  if (directive.trim() === '') throw new Error(`goal ${id} directive: it is empty.`);
  if (directiveSpan(spec, directive) === undefined) {
    throw new Error(`goal ${id} directive: the spec must hold it exactly as given, after \`Directive:\` and inside one pair of quotes (Directive: "<the user's whole message>").`);
  }
  return directive;
}

/** The directive a goal has stored: the one the writer gave, or for a spec written before that, the quoted `Directive:` it holds. */
function storedDirective(spec: GoalSpec | undefined): string | undefined {
  if (!spec) return undefined;
  if (spec.directive !== undefined) return spec.directive;
  const span = directiveSpan(spec.text);
  return span ? spec.text.slice(span.open + 1, span.close) : undefined;
}

function setSpec(project: Project, op: GoalOp, at: string, why: string | undefined, added: string[], did: string[]): void {
  const id = goalRef(project, op.id, added, 'goal');
  const text = cap(op.spec, `goal ${id} spec`, LIMITS.spec);
  const stored = storedDirective(project.goalFiles?.[id]?.spec);
  let given = op.directive;
  if (given?.startsWith(DIRECTIVE_TOKEN)) {
    if (stored === undefined) throw new Error(`goal ${id} directive: it starts with ${DIRECTIVE_TOKEN} but no directive is stored yet; send the user's whole message.`);
    const fresh = given.slice(DIRECTIVE_TOKEN.length).replace(/^\n/, '');
    if (fresh.trim() === '') throw new Error(`goal ${id} directive: ${DIRECTIVE_TOKEN} must be followed by the user's new words.`);
    given = `${stored}\n${fresh}`;
  } else if (given === undefined && DIRECTIVE_REF.test(text)) {
    if (stored === undefined) throw new Error(`goal ${id} spec: it refers to the directive (${DIRECTIVE_TOKEN}) but none is stored yet; send directive with the user's whole message.`);
    given = stored;
  }
  const full = given === undefined ? text : specTextOf({ text, directive: given });
  const directive = given === undefined ? undefined : checkedDirective(id, full, given);
  // The user's own words hold whatever ids they hold (examples, a quoted spec); with the directive known, they are not the spec's criteria.
  const span = directive === undefined ? undefined : directiveSpan(full, directive);
  const own = span ? full.slice(0, span.open) + full.slice(span.close + 1) : full;
  const criteria = new Set([...own.matchAll(CRITERION)].map(m => m[1]));
  if (criteria.size > LIMITS.criteria) throw new Error(`goal ${id} spec: at most ${LIMITS.criteria} criteria (it has ${criteria.size}).`);
  const file = fileFor(project, id);
  const current = file.spec?.version ?? 0;
  if (!Number.isInteger(op.version) || op.version !== current + 1) {
    throw new Error(`goal ${id}: the version must be ${current + 1} (the spec is at v${current}${file.spec ? `, hash ${specHash(file.spec.text)}` : ', none yet'}). Send it again with version ${current + 1}.`);
  }
  const note = (why ?? 'spec set').trim().replace(/\s+/g, ' ').slice(0, 100);
  file.spec = { text, ...(directive === undefined ? {} : { directive }), version: op.version, updatedAt: at, log: [...(file.spec?.log ?? []), `v${op.version} (${today(at)}): ${note}`].slice(-50) };
  did.push(`${id} spec v${op.version}`);
}

/** The ids of the criteria a spec has, as the spec parser reads them (inline and table forms): not an id that only appears in other text, such as the directive's quote. */
function specCriteriaIds(goal: string, stored: GoalSpec | undefined): string[] {
  const specs = parseSpecs(stored && specTextOf(stored), stored?.directive);
  const spec = specs.filter(s => s.goal === goal.toUpperCase()).pop() ?? specs.pop();
  return (spec?.criteria ?? []).map(c => c.id.toUpperCase());
}

/** The text of a revision's source: what a reader needs to find it again. */
const sourceOf = (rev: { kind: AscertainKind; ref?: string }): string => `${rev.kind}${rev.ref ? ` ${rev.ref}` : ''}`;

/**
 * Revises a goal's ascertained directive. It never reads or writes the spec (the directive there stays verbatim), and each revision
 * names its source, which is checked against the goal's own records: an answer is an answered question, a criterion is in the spec.
 * The same text again is not a revision; `implied` left out keeps the current concepts (an empty list clears them).
 */
function ascertain(project: Project, ops: AscertainOp[], at: string, added: string[], did: string[], hold = false): void {
  for (const op of ops) {
    const goal = goalRef(project, op.goal, added, 'ascertain');
    const what = `ascertain ${goal}`;
    const text = cap(op.text, `${what} text`, LIMITS.ascertained);
    const file = fileFor(project, goal);
    const current = file.ascertained;
    const implied = op.implied === undefined ? current?.implied ?? [] : op.implied.map(item => cap(item, `${what} implied concept`, LIMITS.impliedItem));
    if (implied.length > LIMITS.implied) throw new Error(`${what}: at most ${LIMITS.implied} implied concepts (it has ${implied.length}).`);
    if (!(ASCERTAIN_KINDS as readonly string[]).includes(op.kind)) throw new Error(`${what}: kind is one of ${ASCERTAIN_KINDS.join(', ')}.`);
    if (current && current.text === text && current.implied.join('\n') === implied.join('\n')) {
      delete file.ascertainedPending;
      did.push(`${goal} ascertained v${current.version} already current`);
      continue;
    }
    if (op.kind === 'climb' && current) throw new Error(`${what}: the first draft is there already (v${current.version}); revise it from an answer, research, a finding, a criterion or the user.`);
    if (op.kind !== 'climb' && !current) throw new Error(`${what}: there is no ascertained directive yet; the first one has kind climb.`);
    let ref = op.ref?.trim() ? cap(op.ref, `${what} ref`, LIMITS.ref) : undefined;
    let quote: string | undefined;
    if (op.kind === 'answer') {
      if (!ref) throw new Error(`${what}: an answer names its question (ref: Q2, or its key).`);
      const q = questionOf(file, goal, ref, what);
      if (q.status !== 'answered' || q.forgotten) throw new Error(`${what}: ${q.id} is ${q.forgotten ? 'forgotten' : q.status}, not answered; close it with the user's answer first.`);
      ref = q.id;
    } else if (op.kind === 'criterion') {
      const id = ref?.toUpperCase();
      if (!id || !/^C\d+$/.test(id)) throw new Error(`${what}: a criterion is named by its id (ref: C3).`);
      if (file.spec && file.spec.directive === undefined) throw new Error(`${what}: ${goal}'s spec was written without \`directive\`, so its criteria cannot be told from the user's words; amend the spec with it first.`);
      if (!specCriteriaIds(goal, file.spec).includes(id)) throw new Error(`${what}: ${goal} has no criterion ${id} in its spec.`);
      ref = id;
    } else if (op.kind === 'research' || op.kind === 'finding') {
      if (!ref) throw new Error(`${what}: a ${op.kind} names where it came from (ref: the member, task or report).`);
    } else if (op.kind === 'user') {
      quote = cap(op.quote, `${what} quote (the user's own words)`, LIMITS.quote);
    }
    const version = (current?.version ?? 0) + 1;
    const note = cap(op.note, `${what} note`, LIMITS.note, false) || (op.kind === 'climb' ? 'first draft' : 'revised');
    if (hold) {
      // The question is the whole revision as the user is asked about it (text, concepts, source), and its ref is made of all of it,
      // so a proposal that differs in anything has another question and another ref: a yes belongs to exactly one.
      const proposal = { text, ...(op.implied === undefined ? {} : { implied }), kind: op.kind, ...(ref ? { ref } : {}), ...(quote ? { quote } : {}), ...(op.note?.trim() ? { note } : {}), proposedAt: at, version };
      const askRef = createHash('sha256').update(JSON.stringify([goal, proposal])).digest('hex').slice(0, 8);
      const source = sourceOf({ kind: op.kind, ...(ref ? { ref } : {}) });
      const question = `Ascertained directive question. Goal: ${goal}. Revision: v${version}, from ${source}${quote ? ` (the user: "${quote}")` : ''}${op.note?.trim() ? `, noted: ${note}` : ''}. It would become: ${text}${implied.length && op.implied !== undefined ? ` Implied concepts: ${implied.join('; ')}.` : ''} Apply it, yes or no? (ref ${askRef})`;
      file.ascertainedPending = { ...proposal, question, askRef };
      did.push(`${goal} ascertained v${version} proposed (${sourceOf({ kind: op.kind, ...(ref ? { ref } : {}), ...(quote ? { quote } : {}) })}), waiting for the user's yes`);
      continue;
    }
    delete file.ascertainedPending;
    const revision = { version, at, kind: op.kind, ...(ref ? { ref } : {}), ...(quote ? { quote } : {}), note };
    file.ascertained = { text, implied, version, updatedAt: at, revisions: [...(current?.revisions ?? []), revision].slice(-LIMITS.revisions) };
    did.push(`${goal} ascertained v${version} (${sourceOf(revision)})`);
  }
}

/** The user's decision on the revisions that wait: `confirm` applies the proposal (checked again against the goal's records now), `drop` throws it away. */
function decidePending(project: Project, ops: AscertainDecision[], at: string, added: string[], did: string[]): void {
  for (const op of ops) {
    const goal = goalRef(project, op.goal, added, 'ascertainPending');
    const pending = fileFor(project, goal).ascertainedPending;
    if (!pending) throw new Error(`ascertainPending ${goal}: no revision of its ascertained directive waits for the user.`);
    if (op.decision === 'drop') {
      delete fileFor(project, goal).ascertainedPending;
      did.push(`${goal} proposed ascertained revision dropped`);
    } else if (op.decision === 'confirm') {
      const { proposedAt: _at, ...revision } = pending;
      ascertain(project, [{ goal, ...revision }], at, added, did);
    } else {
      throw new Error(`ascertainPending ${goal}: the decision is confirm or drop.`);
    }
  }
}

function queue(project: Project, ops: AskOp[], at: string, added: string[], did: string[]): void {
  for (const op of ops) {
    const goal = goalRef(project, op.goal, added, 'ask');
    if (!(QUESTION_KEYS as readonly string[]).includes(op.key)) throw new Error(`ask: the key must be one of ${QUESTION_KEYS.join(', ')} (anything else is "other", with its text).`);
    const text = cap(op.text, `ask ${goal} ${op.key}`, LIMITS.question);
    const proposed = cap(op.proposed, `ask ${goal} ${op.key} proposed answer`, LIMITS.question);
    const needAt = op.needAt ? cap(op.needAt, `ask ${goal} needAt`, LIMITS.needAt) : undefined;
    if (!['high', 'med', 'low'].includes(op.cost)) throw new Error(`ask ${goal} ${op.key}: cost is high, med or low.`);
    const qid = questionId(op.key, text);
    const known = knownAnswer(project, qid, goal);
    if (known) {
      throw new AnswerKnown(`ask ${goal} ${op.key}: already answered (${known.id}, ${known.goal ?? 'project'}, ${today(known.at)}): "${known.text}"${known.quote ? ` (the user: "${known.quote}")` : ''}. Apply it as "carried from ${known.goal ?? 'the project'}" instead of asking again.`, known.id);
    }
    const file = fileFor(project, goal);
    const twin = file.questions.find(q => q.qid === qid);
    if (twin) throw new Error(`ask ${goal} ${op.key}: ${twin.id} is that question already (${twin.status}); a question is never asked twice.`);
    if (file.questions.length >= LIMITS.queue) throw new Error(`ask ${goal}: the queue has ${LIMITS.queue} records, the most; drop one with close first.`);
    if (file.questions.filter(isOpen).length >= LIMITS.openPerGoal) throw new Error(`ask ${goal}: ${LIMITS.openPerGoal} questions are open already, the most; close one first.`);
    const id = `Q${file.questions.reduce((max, q) => Math.max(max, numberOf(q.id)), 0) + 1}`;
    file.questions.push({ id, key: op.key, qid, text, proposed, cost: op.cost, ...(needAt ? { needAt } : {}), status: 'open', createdAt: at });
    did.push(`${goal} ${id} queued (${op.key})`);
  }
}

function markAsked(project: Project, ops: AskedOp[], at: string, added: string[], did: string[]): void {
  if (ops.length > LIMITS.askedPerCall) throw new Error(`asked: at most ${LIMITS.askedPerCall} questions in one message (it has ${ops.length}).`);
  const reads = project.reads ?? 0;
  const recent = (project.pauses ?? []).filter(read => reads - read < LIMITS.pauseWindow).length;
  if (recent >= LIMITS.pauses) throw new Error(`asked: ${LIMITS.pauses} messages with questions in the last ${LIMITS.pauseWindow} turns is the most; carry the questions to a later one (or assume them).`);
  for (const op of ops) {
    const goal = goalRef(project, op.goal, added, 'asked');
    const file = fileFor(project, goal);
    const q = questionOf(file, goal, op.key, `asked ${goal}`);
    if (q.status !== 'open') throw new Error(`asked ${goal} ${q.id}: it is ${q.status}, not open.`);
    if (file.questions.filter(x => x.askedAt).length >= LIMITS.askedPerGoal) throw new Error(`asked ${goal}: ${LIMITS.askedPerGoal} questions asked over the life of a goal is the most.`);
    const unanswered = Object.values(project.goalFiles ?? {}).flatMap(f => f.questions).filter(x => x.status === 'asked').length;
    if (q.cost !== 'high' && unanswered >= LIMITS.askedUnansweredProject) throw new Error(`asked ${goal} ${q.id}: ${unanswered} questions wait for an answer already (the most is ${LIMITS.askedUnansweredProject}, a high-cost one excepted).`);
    q.status = 'asked';
    q.askedAt = at;
    q.askedRead = reads;
    did.push(`${goal} ${q.id} asked`);
  }
  project.pauses = [...(project.pauses ?? []), reads].slice(-20);
}

function closeQuestions(project: Project, ops: CloseOp[], at: string, added: string[], did: string[]): void {
  for (const op of ops) {
    const goal = goalRef(project, op.goal, added, 'close');
    const q = questionOf(fileFor(project, goal), goal, op.key, `close ${goal}`);
    if (!isOpen(q)) throw new Error(`close ${goal} ${q.id}: it is ${q.status} already.`);
    if (!['answered', 'assumed', 'dropped'].includes(op.status)) throw new Error(`close ${goal} ${q.id}: status is answered, assumed or dropped.`);
    if (op.status === 'answered') {
      q.answer = cap(op.answer, `close ${goal} ${q.id} answer`, LIMITS.chars.answers);
      q.quote = cap(op.quote, `close ${goal} ${q.id} quote (the user's own words)`, LIMITS.quote);
      addEntry(project, { section: 'answers', text: q.answer, quote: q.quote, goal, key: q.key, qid: q.qid, question: q.text, links: [`${goal}/${q.id}`], scope: op.scope ?? 'project' }, at, did);
    }
    q.status = op.status;
    q.closedAt = at;
    did.push(`${goal} ${q.id} ${op.status}`);
  }
}

function addNotes(project: Project, ops: NoteOp[], at: string, added: string[], did: string[]): void {
  for (const op of ops) {
    const section = op.section;
    if (!MEMORY_SECTIONS.includes(section)) throw new Error(`note: the section is one of ${MEMORY_SECTIONS.join(', ')}.`);
    const text = cap(op.text, `note ${section}`, LIMITS.chars[section]);
    const quote = section === 'glossary' ? cap(op.quote, 'note glossary quote', LIMITS.quote, false) : cap(op.quote, `note ${section} quote (the user's own words)`, LIMITS.quote);
    const scope = op.scope === 'goal' ? 'goal' : 'project';
    const goal = op.goal ? goalRef(project, op.goal, added, `note ${section}`) : undefined;
    if (scope === 'goal' && !goal) throw new Error(`note ${section}: a goal-scoped note names its goal.`);
    if (op.key !== undefined && !(QUESTION_KEYS as readonly string[]).includes(op.key)) throw new Error(`note ${section}: the key must be one of ${QUESTION_KEYS.join(', ')}.`);
    addEntry(project, { section, text, ...(quote ? { quote } : {}), ...(goal ? { goal } : {}), ...(op.key ? { key: op.key, ...(op.key === 'other' ? {} : { qid: op.key }) } : {}), scope }, at, did);
  }
}

/** An answer is stored twice, as a memory entry and on the question it closed (named by the entry's links): forgetting it removes both, and only those. */
function purgeAnswer(project: Project, gone: MemoryEntry): void {
  for (const link of gone.links ?? []) {
    const [goal, id] = link.split('/');
    const q = project.goalFiles?.[goal]?.questions.find(x => x.id === id);
    if (!q || q.status !== 'answered') continue;
    delete q.answer;
    delete q.quote;
    q.forgotten = true;
  }
}

export function forget(project: Project, ops: ForgetOp[], did: string[]): void {
  for (const op of ops) {
    const entries = memoryOf(project);
    const index = entries.findIndex(e => e.section === op.section && e.id.toLowerCase() === op.id.trim().toLowerCase());
    if (index < 0) throw new Error(`forget ${op.id}: no such entry in ${op.section}.`);
    const [gone] = entries.splice(index, 1);
    did.push(`forgot ${gone.id}`);
    if (gone.section === 'answers') purgeAnswer(project, gone);
  }
}

/** Applies the goal side of a `project_update`, after the one-liners. `added`: the ids of the goals the same call added. */
export function applyGoalOps(project: Project, ops: GoalOps, at: string, why: string | undefined, added: string[], did: string[], options: { holdAscertain?: boolean } = {}): void {
  if (ops.goal) setSpec(project, ops.goal, at, why, added, did);
  if (ops.ask?.length) queue(project, ops.ask, at, added, did);
  if (ops.asked?.length) markAsked(project, ops.asked, at, added, did);
  if (ops.close?.length) closeQuestions(project, ops.close, at, added, did);
  if (ops.ascertainPending?.length) decidePending(project, ops.ascertainPending, at, added, did);
  if (ops.ascertain?.length) ascertain(project, ops.ascertain, at, added, did, options.holdAscertain);
  if (ops.note?.length) addNotes(project, ops.note, at, added, did);
  if (ops.forget?.length) forget(project, ops.forget, did);
}

/** Marks an answer carried: the goal that asked again counts it as used, so it stays in the always-read set. */
export function touchEntry(project: Project, entryId: string): void {
  const entry = project.memory?.entries.find(e => e.id === entryId);
  if (entry) entry.usedGoal = Math.max(entry.usedGoal, latestGoal(project));
}
