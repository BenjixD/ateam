// The goal spec as phase 1a writes it: plain text in the project context (docs/goals.md, "The text format"). This reads it back
// for the audit and the stop-rule tally. Pure: no file access. It is tolerant of the two shapes the design shows (the one-paragraph
// form the orchestrator prompt gives, and the bulleted or table form of the design doc) and never throws on text that has no spec.

export type Check = 'signal' | 'grader' | 'human';
export type By = 'user' | 'approved' | 'draft';

export interface ParsedCriterion {
  id: string;
  text: string;
  check?: Check;
  how?: string;
  by: By;
  /** The user's words as the spec quotes them. */
  quote?: string;
  /** The spec's own mark on the criterion, when its last `;` clause starts with one ("...; met."). */
  mark?: 'met' | 'unmet' | 'partial';
  guardrail: boolean;
}

export interface ParsedQuestion {
  id: string;
  text: string;
  proposed?: string;
}

export interface ParsedSpec {
  goal: string;
  version: number;
  status?: string;
  /** The directive as the spec has it: the user's whole words, every message of it. */
  directive?: string;
  directives: string[];
  why: string[];
  outcome?: string;
  signal?: string;
  criteria: ParsedCriterion[];
  nonGoals: string[];
  horizon?: string;
  review?: string;
  assumed?: string;
  /** The text of the `Why`, `Not` and `Alternatives` labels, whole. */
  whyText?: string;
  notText?: string;
  alternativesText?: string;
  alternatives: string[];
  questions: ParsedQuestion[];
  /** Only the directive and the signal, no criteria: the one-line form used after two specs got no reaction. */
  oneLine: boolean;
  raw: string;
}

/** A quote with one of these cannot make a criterion `by: user` (design 4.4): a musing, not a requirement. */
export const HEDGE_WORDS = ['maybe', 'might', 'perhaps', 'someday', 'could', 'possibly', 'eventually', 'wondering', 'idea', 'thinking about', 'what if', 'not sure', 'I guess'] as const;

export function hedgeWords(text: string): string[] {
  return HEDGE_WORDS.filter(word => new RegExp(`(^|[^\\p{L}])${word.replace(/ /g, '\\s+')}(?![\\p{L}])`, 'iu').test(text));
}

const STATUSES = ['proposed', 'approved', 'met', 'dropped'];
const HEADER = /^[\s>*-]*(?:#{1,6}\s*)?\**\s*Spec\s+(G\d+)\s+v(\d+)\s*\**\s*[([]?\s*(proposed|approved|met|dropped)?\s*[)\]]?/i;
const LABELS = 'Directives?|Why|Outcome|Signal|Criteria|Not|Horizon|Review|Alternatives|Assumed|Questions';
/** A quote may wrap over lines (the directive is the user's whole message) but not over a blank line: a section ends there. */
const QUOTE = /"(?:[^"\n]|\n(?!\s*\n))*"|\u201c(?:[^\u201d\n]|\n(?!\s*\n))*\u201d/g;

/** The text with every quoted span blanked out (same length), so that labels and brackets inside a quote are not read as structure. */
const masked = (text: string): string => text.replace(QUOTE, span => `${span[0]}${'\u0001'.repeat(Math.max(0, span.length - 2))}${span[span.length - 1]}`);

const unquote = (span: string): string => span.slice(1, -1).trim();
const quotesIn = (text: string): string[] => (text.match(QUOTE) ?? []).map(unquote).filter(Boolean);
const trimEnd = (text: string): string => text.replace(/[\s.;,·|]+$/g, '').replace(/^[\s.;,·|:]+/, '').trim();
const split = (text: string, separator: RegExp): string[] => text.split(separator).map(trimEnd).filter(Boolean);

const LATER_LABEL = '(?:Why|Outcome|Signal|Criteria|Not|Horizon|Review|Alternatives|Assumed|Questions)';
/** What follows the quote that closes the directive: the next label (`. Why:`, a new line's `Criteria:`) or the end of the spec. */
const AFTER_CLOSE = new RegExp(`^\\s*[.;\u00b7]?[\\s>*-]*\\**${LATER_LABEL}\\**(?:\\s*\\([^)\\n]*\\))?\\s*:|^\\s*[.;\u00b7]?\\s*$`, 'i');
const OPENERS = /[\s([{>:;,-]/;

/**
 * Where the verbatim directive lies in a spec body: from its opening quote to the quote that closes it. The directive is the user's own
 * message (docs/goals.md), so everything inside it (blank lines, headings, tables, lists, code fences, `Why:` or `Criteria:` lines, ids
 * like `C9 [signal]`, quotes of its own) is their text and never the spec's structure. The closing quote is the one that brings the
 * quotes opened inside the message back to its own level and is followed by a label or the end; an opening quote follows a space or
 * a bracket, a closing one a word. A message whose quotes do not pair falls back to the first quote followed by a label.
 */
export function directiveSpan(body: string, explicit?: string): { open: number; close: number } | undefined {
  const label = body.match(/Directives?\s*:\**\s*/i);
  if (!label) return undefined;
  const open = label.index! + label[0].length;
  if (explicit !== undefined) {
    // The writer gave the user's message: it is found by its text, never by its quote marks.
    const end = open + 1 + explicit.length;
    return /["\u201c]/.test(body[open] ?? '') && body.startsWith(explicit, open + 1) && /["\u201d]/.test(body[end] ?? '') ? { open, close: end } : undefined;
  }
  if (!/["\u201c]/.test(body[open] ?? '')) return undefined;
  let depth = 1;
  let first: number | undefined;
  for (let i = open + 1; i < body.length; i++) {
    const c = body[i]!;
    if (c !== '"' && c !== '\u201c' && c !== '\u201d') continue;
    const opens = c === '\u201c' || (c === '"' && (i === 0 || OPENERS.test(body[i - 1]!)));
    if (opens) { depth++; continue; }
    const ends = AFTER_CLOSE.test(body.slice(i + 1));
    if (ends) first ??= i;
    if (depth > 1) { depth--; continue; }
    if (ends) return { open, close: i };
  }
  return first === undefined ? undefined : { open, close: first };
}

/** The directive the writer gave, where the spec holds it; else the best guess from the quote marks (a spec written without it). */
const spanOf = (body: string, explicit?: string) => directiveSpan(body, explicit) ?? directiveSpan(body);

/** The body with the directive's inside blanked (newlines kept, so every position stays): what is left is the spec's own structure. */
function withoutDirective(body: string, explicit?: string): string {
  const span = spanOf(body, explicit);
  return span ? body.slice(0, span.open + 1) + body.slice(span.open + 1, span.close).replace(/[^\n]/g, '\u0001') + body.slice(span.close) : body;
}

/** A label that comes after the directive: once the body has one, the directive is over and a blank line ends the section. */
const AFTER_DIRECTIVE = /(?:^|[\s.;·|*-])\**(?:Why|Outcome|Signal|Criteria)\**(?:\s*\([^)\n]*\))?\s*:/i;

/**
 * The lines of each `Spec G<n> v<m>` section: from its header to the next heading or spec header, or to the first blank line after the
 * directive. The directive is the user's own message, whole (docs/goals.md), so it may hold blank lines: until a `Why:`, `Outcome:`,
 * `Signal:` or `Criteria` label has been read, a blank line does not end the section.
 */
export function specSections(text: string, explicit?: string): Array<{ header: RegExpMatchArray; body: string }> {
  const lines = text.split(/\r?\n/);
  const out: Array<{ header: RegExpMatchArray; body: string }> = [];
  for (let index = 0; index < lines.length; index++) {
    const header = lines[index]!.match(HEADER);
    if (!header) continue;
    const body = [lines[index]!.slice(header[0].length)];
    const tail = lines.slice(index).join('\n').slice(header[0].length);
    const span = spanOf(tail, explicit);
    const forcedUntil = span && tail.slice(0, span.open).split('\n').length <= 2 ? index + tail.slice(0, span.close).split('\n').length - 1 : index;
    for (;;) {
      if (index < forcedUntil) { body.push(lines[++index]!); continue; }
      let next = index + 1;
      if (next < lines.length && lines[next]!.trim() === '' && !AFTER_DIRECTIVE.test(withoutDirective(body.join('\n'), explicit))) {
        while (next < lines.length && lines[next]!.trim() === '') next++;
      }
      const line = lines[next];
      if (line === undefined || line.trim() === '' || /^\s*#{1,6}\s/.test(line) || HEADER.test(line)) break;
      while (index < next) body.push(lines[++index]!);
    }
    out.push({ header, body: body.join('\n') });
  }
  return out;
}

/**
 * `masked`, and a directive that holds a blank line blanked whole, up to the label that starts a later line: the directive is the user's message, which may hold blank
 * lines and quotes inside quotes, so its quote marks cannot be paired; what follows the directive is read as before.
 */
function maskedDirective(body: string, explicit?: string): string {
  const span = spanOf(body, explicit);
  if (span) return withoutDirective(body, explicit).slice(0, span.close + 1) + masked(body.slice(span.close + 1));
  const start = body.search(/Directives?\s*:/i);
  const end = body.search(/\n[ \t>*-]*\**(?:Why|Outcome|Signal|Criteria)\b/i);
  if (start < 0 || end < start) return masked(body);
  const from = start + body.slice(start).indexOf(':') + 1;
  if (!/\n[ \t]*\n/.test(body.slice(from, end))) return masked(body);
  return body.slice(0, from) + body.slice(from, end).replace(/[^\n]/g, '\u0001') + masked(body.slice(end));
}

/** The body cut at its labels (`Signal:`, `Criteria (at most 7):` ...), found outside quotes. */
function fields(body: string, explicit?: string): Map<string, string> {
  const hidden = maskedDirective(body, explicit);
  const found = [...hidden.matchAll(new RegExp(`(?:^|[\\s.;·|*-])\\**(${LABELS})\\**(?:\\s*\\([^)\\n]*\\))?\\s*:\\**`, 'gi'))];
  const out = new Map<string, string>();
  found.forEach((match, i) => {
    const start = match.index! + match[0].length;
    const end = i + 1 < found.length ? found[i + 1]!.index! : body.length;
    const label = match[1]!.toLowerCase().replace(/^directives$/, 'directive');
    if (!out.has(label)) out.set(label, body.slice(start, end).trim());
  });
  return out;
}

/** `[signal; user "<quote>"]`, `[signal: test x, user, quote: "<quote>"]`, `[grader | draft]`: check, by, how and quote. */
function parseBracket(inner: string): Pick<ParsedCriterion, 'check' | 'how' | 'by' | 'quote' | 'guardrail'> {
  const quoted = quotesIn(inner);
  let offset = 0;
  const tokens: string[] = [];
  for (const part of masked(inner).split(/([;,|])/)) {
    if (/^[;,|]$/.test(part)) { offset += part.length; continue; }
    tokens.push(inner.slice(offset, offset + part.length).trim());
    offset += part.length;
  }
  let check: Check | undefined;
  let how: string | undefined;
  let by: By = 'draft';
  let guardrail = false;
  let quote = quoted[0];
  for (const token of tokens.filter(Boolean)) {
    const word = token.match(/^(signal|grader|human|user|approved|draft|guardrail|quote)\b\s*:?\s*(.*)$/is);
    if (!word) continue;
    const kind = word[1]!.toLowerCase();
    if (kind === 'signal' || kind === 'grader' || kind === 'human') { check = check ?? kind; if (kind === 'signal' && word[2] && !/^["\u201c]/.test(word[2])) how = word[2].trim(); }
    else if (kind === 'user' || kind === 'approved') { if (by === 'draft') by = kind; }
    else if (kind === 'guardrail') guardrail = true;
    else if (kind === 'quote') quote = quotesIn(word[2] ?? '')[0] ?? quote;
  }
  return { ...(check ? { check } : {}), ...(how ? { how } : {}), by, ...(quote ? { quote } : {}), guardrail };
}

function parseInlineCriteria(text: string): ParsedCriterion[] {
  const hidden = masked(text);
  const starts = [...hidden.matchAll(/(?:^|[\s;.,])(C\d+)\s*\[/g)];
  return starts.map((match, i) => {
    const open = match.index! + match[0].length - 1;
    let close = hidden.indexOf(']', open);
    if (close < 0) close = hidden.length;
    const end = i + 1 < starts.length ? starts[i + 1]!.index! : text.length;
    const rest = text.slice(close + 1, Math.max(close + 1, end));
    const how = rest.match(/;\s*how\s*:\s*([\s\S]*)$/i);
    const sentence = trimEnd(how ? rest.slice(0, how.index) : rest);
    const bracket = parseBracket(text.slice(open + 1, close));
    return { id: match[1]!, text: sentence, ...bracket, ...(bracket.how ?? how?.[1] ? { how: trimEnd(how?.[1] ?? bracket.how ?? '') } : {}) };
  });
}

/** A Markdown table with an `id` and a `by` column (design 3.1 / 4.3 style). */
function parseTableCriteria(body: string): ParsedCriterion[] {
  const hidden = body.replace(QUOTE, span => span.replace(/[^\n]/g, '\u0001')).split('\n');
  const rows = body.split('\n').filter((_, i) => hidden[i]!.trim().startsWith('|')).map(line => line.trim());
  if (rows.length < 2) return [];
  const cells = (line: string) => line.replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const head = cells(rows[0]!).map(cell => cell.toLowerCase());
  const at = (name: string) => head.findIndex(cell => cell === name);
  if (at('id') < 0 || at('by') < 0) return [];
  const get = (row: string[], name: string) => (at(name) >= 0 ? row[at(name)] : undefined);
  return rows.slice(1).map(cells).filter(row => /^C\d+$/i.test(row[at('id')] ?? '')).map(row => {
    const check = (get(row, 'check') ?? '').toLowerCase().match(/signal|grader|human/)?.[0] as Check | undefined;
    const by = (get(row, 'by') ?? '').toLowerCase().match(/user|approved|draft/)?.[0] as By | undefined;
    const quote = quotesIn(get(row, 'quote') ?? '')[0] ?? (get(row, 'quote') ?? '').replace(/^["\u201c]|["\u201d]$/g, '').trim();
    return {
      id: row[at('id')]!.toUpperCase(), text: get(row, 'text') ?? '', ...(check ? { check } : {}), ...(get(row, 'how') ? { how: get(row, 'how')! } : {}),
      by: by ?? 'draft', ...(quote ? { quote } : {}), guardrail: /guardrail/i.test(row.join(' ')),
    };
  });
}

function parseQuestions(text: string): ParsedQuestion[] {
  const hidden = masked(text);
  const starts = [...hidden.matchAll(/(?:^|[\s;.])(Q\d+)\b/g)];
  return starts.map((match, i) => {
    const end = i + 1 < starts.length ? starts[i + 1]!.index! : text.length;
    const body = text.slice(match.index! + match[0].length, end).trim();
    const proposed = body.match(/\(\s*proposed\s*:\s*([^)]*)\)/i);
    return { id: match[1]!, text: trimEnd(proposed ? body.replace(proposed[0], '') : body), ...(proposed ? { proposed: proposed[1]!.trim() } : {}) };
  });
}

/** The mark a spec puts on a criterion: its last `;` clause starts with `met`, `unmet`, `not met` or `partial` ("...; met.", "...; partial: no click yet"). */
export function markOf(text: string): 'met' | 'unmet' | 'partial' | undefined {
  const last = text.split(';').pop()!.trim().toLowerCase();
  if (text.indexOf(';') < 0) return undefined;
  const word = last.match(/^(met|unmet|not met|partial(?:ly)?)\b/)?.[1];
  return word === 'met' ? 'met' : word === 'unmet' || word === 'not met' ? 'unmet' : word ? 'partial' : undefined;
}

export function parseSpec(section: { header: RegExpMatchArray; body: string }, explicit?: string): ParsedSpec {
  const { header, body } = section;
  const f = fields(body, explicit);
  const directiveText = f.get('directive') ?? '';
  const directiveQuotes = quotesIn(directiveText);
  const status = (header[3] ?? body.match(new RegExp(`^\\s*[\\[(]\\s*(${STATUSES.join('|')})\\s*[\\])]`, 'i'))?.[1])?.toLowerCase();
  const criteriaText = f.get('criteria') ?? '';
  const table = parseTableCriteria(criteriaText);
  const criteria = table.length ? table : parseInlineCriteria(criteriaText);
  const get = (name: string) => { const value = f.get(name); return value ? trimEnd(value) : undefined; };
  const signal = get('signal');
  return {
    goal: header[1]!.toUpperCase(),
    version: Number(header[2]),
    ...(status ? { status } : {}),
    ...(directiveText.trim() ? { directive: directiveText.trim() } : {}),
    directives: directiveQuotes.length ? directiveQuotes : directiveText ? [trimEnd(directiveText)] : [],
    why: split(f.get('why') ?? '', /\s*(?:->|\u2192)\s*/),
    ...(get('outcome') ? { outcome: get('outcome')! } : {}),
    ...(signal ? { signal } : {}),
    criteria: criteria.map(c => { const mark = markOf(c.text); return mark ? { ...c, mark } : c; }),
    nonGoals: split(f.get('not') ?? '', /;/),
    ...(get('horizon') ? { horizon: get('horizon')! } : {}),
    ...(get('review') ? { review: get('review')! } : {}),
    ...(get('assumed') ? { assumed: get('assumed')! } : {}),
    ...(get('why') ? { whyText: get('why')! } : {}),
    ...(get('not') ? { notText: get('not')! } : {}),
    ...(get('alternatives') ? { alternativesText: get('alternatives')! } : {}),
    alternatives: split(f.get('alternatives') ?? '', /;/),
    questions: parseQuestions(f.get('questions') ?? ''),
    oneLine: criteria.length === 0 && directiveText !== '' && signal !== undefined,
    raw: `${header[0].trim()}${body}`,
  };
}

/** Every spec section in `text` (a project context). Text with no spec gives an empty list. `directive` is the user's message the spec's writer gave: its boundary is then exact. */
export function parseSpecs(text: string | undefined, directive?: string): ParsedSpec[] {
  return text ? specSections(text, directive).map(section => parseSpec(section, directive)) : [];
}

/**
 * Whether a criterion may block a review, as GOAL_RULES says (server/team/prompt.ts): a `user` criterion, or an `approved` signal one
 * (which blocks only when a reviewer ran its check and saw it fail). A draft, a draft signal too, and an approved grader or human
 * criterion are notes. `by` and `check` are the raw cells of a review table or the parsed values of a spec.
 */
export const blocksAt = (by: string | undefined, check: string | undefined): boolean => /\buser\b/i.test(by ?? '') || (/\bapproved\b/i.test(by ?? '') && /\bsignal\b/i.test(check ?? ''));
export const canBlock = (criterion: ParsedCriterion): boolean => blocksAt(criterion.by, criterion.check);

/** Whether a criterion makes the goal need both reviewers: any `user` or `approved` criterion, whatever its check. */
export const isBinding = (criterion: ParsedCriterion): boolean => criterion.by === 'user' || criterion.by === 'approved';

/** Whether a criterion carries an executable check. */
export const hasSignal = (spec: ParsedSpec): boolean => spec.criteria.some(criterion => criterion.check === 'signal');

const normalDirective = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The units a spec stands for in the stop rule: each distinct directive quote it carries, per goal (a directive attached to an existing goal is
 * a spec of its own), or the goal itself when it has none.
 */
export const unitsOf = (spec: ParsedSpec): string[] => (spec.directives.length ? spec.directives.map(directive => `${spec.goal} ${normalDirective(directive)}`) : [spec.goal]);
