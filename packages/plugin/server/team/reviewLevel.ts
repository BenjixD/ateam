// How many reviewers a pull request needs before it merges, decided from its diff and never from what an agent says about it.
// `gh pr diff <n> | agent-teams review-level` prints it; the orchestrator's and the coders' rules say to ask it.
//   none: only documentation changed, so the coder merges on its own.
//   one:  a small change (SMALL_DIFF_LINES or fewer changed lines, tests included) that touches no permission, policy, consent,
//         merge-gate or standing-rule file: one reviewer of the pair approves, on a short brief.
//   both: everything else, as before. Whatever the check cannot read (no diff, a binary file) is `both`.

export type ReviewLevel = 'none' | 'one' | 'both';

export const SMALL_DIFF_LINES = 100;

export interface DiffStat {
  files: string[];
  lines: number;
  binary: boolean;
}

/** What the reviewer of a small diff is told: the task carries the directive and the criteria, this is the rest. */
export const SHORT_BRIEF = 'Short brief: review only what the diff changes against the criteria; do not rerun the full suite; answer in at most five lines (verdict, the evidence for it, any criterion that fails).';

/** Rule text, not documentation: a Markdown file here changes what an agent does. */
const RULE_TEXT = /(^|\/)(agents|skills|templates|pack)\/|(^|\/)prompt\.ts$/;
const RISKY = /(^|\/)team\/tools\.ts$|permission|policy|consent|confirm|approv|explicit|shellcommands|prreview|reviewlevel|amend|identity|signin|auth|gate|merge/i;

const isDoc = (path: string): boolean => /\.md$/i.test(path) && !RULE_TEXT.test(path);

/** The files and changed lines of a unified diff (`git diff`, `gh pr diff`). A rename counts both of its paths. */
export function parseDiff(text: string): DiffStat {
  const files = new Set<string>();
  let lines = 0;
  let binary = false;
  let inHunk = false;
  for (const line of text.split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) {
      inHunk = false;
      files.add(header[1]!);
      files.add(header[2]!);
    } else if (line.startsWith('@@')) inHunk = true;
    else if (/^(Binary files .* differ|GIT binary patch)/.test(line)) binary = true;
    else if (inHunk && (line.startsWith('+') || line.startsWith('-'))) lines += 1;
  }
  return { files: [...files], lines, binary };
}

export function reviewLevel(diff: DiffStat): { level: ReviewLevel; reason: string } {
  if (!diff.files.length) return { level: 'both', reason: 'no diff to read' };
  if (diff.files.every(isDoc)) return { level: 'none', reason: 'documentation only' };
  if (diff.binary) return { level: 'both', reason: 'a binary file changed' };
  const risky = diff.files.find(path => RISKY.test(path) || RULE_TEXT.test(path));
  if (risky) return { level: 'both', reason: `${risky} is permission, policy, consent, merge-gate or rule code` };
  if (diff.lines > SMALL_DIFF_LINES) return { level: 'both', reason: `${diff.lines} changed lines, more than ${SMALL_DIFF_LINES}` };
  return { level: 'one', reason: `${diff.lines} changed lines in ${diff.files.length} files, none of them risky` };
}

/** The CLI's answer for a diff read from stdin. */
export function describeReviewLevel(text: string, json: boolean): string {
  const diff = parseDiff(text);
  const { level, reason } = reviewLevel(diff);
  if (json) return `${JSON.stringify({ level, reason, lines: diff.lines, files: diff.files })}\n`;
  const who = { none: 'no reviewer: the coder merges', one: 'one reviewer of the pair approves the exact head', both: 'both reviewers of the pair approve the exact head' }[level];
  return `${level}: ${who} (${reason})\n${level === 'one' ? `${SHORT_BRIEF}\n` : ''}`;
}
