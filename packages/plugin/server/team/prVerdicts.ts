// The reviewers' joint verdict on a pull request (T-1348): each reviewer of an always-on PR-review team records the blocking issues it found, and what is
// posted on GitHub is only the blocking issues every reviewer raised. The first reviewer to record is the anchor: its issues are the candidates, and every
// other reviewer says which of them it also found. Nothing is posted when there are none, or while a reviewer has not recorded: not even an approval.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

/** What a posted review may say: the agreed blocking issues, a couple of lines, not the review itself. */
export const MAX_BODY = 400;
export const MAX_BODY_LINES = 3;
export const MAX_ISSUE_TEXT = 120;
export const MAX_ISSUES = 10;

/** Why a text is too long for a posted review (more than 3 lines or 400 characters once trimmed), or undefined. Lines are counted as any reader sees them, blank ones too. */
export function bodyProblem(text: string): string | undefined {
  const body = text.trim();
  if (body.length > MAX_BODY) return `A posted review is at most ${MAX_BODY} characters: give the blocking reasons only; the whole review stays in your report.`;
  if (body.split(/\r\n|[\n\r\u0085\u2028\u2029]/).length > MAX_BODY_LINES) return `A posted review is at most ${MAX_BODY_LINES} lines: give the blocking reasons only; the whole review stays in your report.`;
  return undefined;
}

/** A short fingerprint of a list of issues (codes and wording): what a reviewer names to say which wording it checked its confirmation against. */
export const revisionOf = (issues: readonly Issue[]): string =>
  createHash('sha256').update(JSON.stringify(issues.map(issue => [issue.code, issue.text]))).digest('hex').slice(0, 8);

export interface Issue {
  /** The reviewer's own code for it (`mono#12-S2`): what another reviewer names to say it found the same. */
  code: string;
  text: string;
}

export interface Verdict {
  issues: Issue[];
  /** Codes of the anchor's issues this reviewer also found on its own. */
  confirms: string[];
  /** When the reviewer first recorded for this head: it keeps its place when it records again. */
  at: string;
}

export interface Entry {
  /** The head commit the verdicts are about (each head of a PR is its own entry, so a post is remembered whatever head the PR goes to next). */
  sha: string;
  verdicts: Record<string, Verdict>;
  /** The text that was posted for this head: it is posted once. */
  posted?: string;
}

export type Verdicts = Record<string, Entry>;

export const keyOf = (repo: string, pr: number, sha: string): string => `${repo.toLowerCase()}#${pr}@${sha.toLowerCase()}`;

const FILE = 'pr-verdicts.json';
const own = (record: object, key: string) => Object.hasOwn(record, key);

export function readVerdicts(folder: string): Verdicts {
  const path = join(folder, FILE);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Verdicts) : {};
  } catch {
    return {};
  }
}

export function writeVerdicts(folder: string, verdicts: Verdicts): void {
  const path = join(folder, FILE);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(verdicts, null, 2) + '\n');
  renameSync(tmp, path);
}

/** The reviewer that recorded first for this head. */
export function anchorOf(entry: Entry): string | undefined {
  return Object.entries(entry.verdicts).sort(([a, x], [b, y]) => (x.at < y.at ? -1 : x.at > y.at ? 1 : a < b ? -1 : 1))[0]?.[0];
}

export interface Joint {
  anchor?: string;
  /** Reviewers that have not recorded for this head. */
  pending: string[];
  /** The anchor's issues that every other reviewer also found, in the anchor's order. */
  agreed: Issue[];
  complete: boolean;
}

/** Where the reviewers stand: `reviewers` are the ones that must record (those running on the team, and any that already did). */
export function judge(entry: Entry, reviewers: readonly string[]): Joint {
  const labels = [...new Set([...reviewers, ...Object.keys(entry.verdicts)])];
  const pending = labels.filter(label => !own(entry.verdicts, label));
  const anchor = anchorOf(entry);
  const others = labels.filter(label => label !== anchor && own(entry.verdicts, label));
  const agreed = anchor ? entry.verdicts[anchor].issues.filter(issue => others.every(label => entry.verdicts[label].confirms.includes(issue.code))) : [];
  return { ...(anchor ? { anchor } : {}), pending, agreed, complete: pending.length === 0 && Boolean(anchor) };
}

/**
 * The text to post for the agreed issues: one `code: text` line each, and when they do not fit the cap (3 lines, 400 characters) as many as fit and a last line
 * saying how many more there are. Empty for no agreed issue.
 */
export function agreedBody(agreed: readonly Issue[]): string {
  const lines = agreed.map(issue => `${issue.code}: ${issue.text}`);
  if (!lines.length) return '';
  if (!bodyProblem(lines.join('\n'))) return lines.join('\n');
  for (let kept = Math.min(lines.length, MAX_BODY_LINES) - 1; kept >= 0; kept--) {
    const text = [...lines.slice(0, kept), `+${lines.length - kept} more agreed blocking issues`].join('\n');
    if (!bodyProblem(text)) return text;
  }
  return `+${lines.length} agreed blocking issues`;
}

/**
 * Records `label`'s verdict for `sha` under `key`. Returns the entry (the caller writes it) and the codes of the other reviewers' confirmations that were
 * withdrawn: when the anchor changes the text of an issue, or drops it, those who confirmed the earlier wording have not agreed to the new one.
 */
export function record(verdicts: Verdicts, key: string, sha: string, label: string, issues: Issue[], confirms: string[], now: string): { entry: Entry; withdrawn: string[] } {
  const entry = own(verdicts, key) ? verdicts[key] : (verdicts[key] = { sha, verdicts: {} });
  const before = own(entry.verdicts, label) ? entry.verdicts[label] : undefined;
  const isAnchor = !before ? Object.keys(entry.verdicts).length === 0 : anchorOf(entry) === label;
  const withdrawn: string[] = [];
  if (before && isAnchor) {
    const now_ = new Map(issues.map(issue => [issue.code, issue.text]));
    const was = new Map(before.issues.map(issue => [issue.code, issue.text]));
    for (const [other, verdict] of Object.entries(entry.verdicts)) {
      if (other === label) continue;
      const kept = verdict.confirms.filter(code => !was.has(code) || was.get(code) === now_.get(code));
      for (const code of verdict.confirms) if (!kept.includes(code)) withdrawn.push(`${other}:${code}`);
      verdict.confirms = kept;
    }
  }
  entry.verdicts[label] = { issues, confirms, at: before?.at ?? now };
  return { entry, withdrawn };
}
