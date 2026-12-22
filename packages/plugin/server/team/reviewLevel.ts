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
  /** A header the parser could not read to two paths, or a rename it could not see both sides of: never guessed at. */
  unreadable: boolean;
}

/** What the reviewer of a small diff is told: the task carries the directive and the criteria, this is the rest. */
export const SHORT_BRIEF = 'Short brief: review only what the diff changes against the criteria; do not rerun the full suite; answer in at most five lines (verdict, the evidence for it, any criterion that fails).';

/** Documentation: Markdown under docs/, and the README-like files. Nothing else is `none`, so a new kind of file is never skipped by default. */
const DOC = /^docs\/.+\.md$|(^|\/)(README|OVERVIEW|CHANGELOG|CONTRIBUTING|NOTICE)(\.md)?$/i;
/** Code that may be `one`: ordinary source and tests. Anything else (aoo definitions, scripts, config, rule folders) needs both. */
const ORDINARY = /^packages\/(plugin\/(server|bin|test|shared|eval)|tui\/(src|test))\/.+\.tsx?$/;
/** Names that mark permission, policy, consent, merge-gate or standing-rule code, wherever it is. */
const RISKY = /(^|\/)team\/tools\.ts$|permission|policy|consent|confirm|approv|explicit|shellcommands|prreview|reviewlevel|amend|identity|signin|auth|gate|merge|grant|ownpaths|destination|allowed|charter|packrules|budget|prompt|tasktools|taskservice|rolekind|retire|adopt/i;

const RULE_FOLDER = /(^|\/)(agents|skills|templates|pack|aoo)\//;
const isDoc = (path: string): boolean => DOC.test(path) && !RULE_FOLDER.test(path);

/** The files and changed lines of a unified diff (`git diff`, `gh pr diff`). A rename counts both of its paths. */
export function parseDiff(text: string): DiffStat {
  const files = new Set<string>();
  let lines = 0;
  let binary = false;
  let unreadable = false;
  let inHunk = false;
  let pair = false;
  const end = () => { if (pair) unreadable = true; pair = false; };
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      end();
      inHunk = false;
      const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (!header) unreadable = true;
      else {
        files.add(header[1]!);
        files.add(header[2]!);
        pair = header[1] !== header[2];
      }
    } else if (!inHunk && /^(rename|copy) (from|to) /.test(line)) {
      files.add(line.replace(/^(rename|copy) (from|to) /, ''));
      pair = false;
    } else if (line.startsWith('@@')) inHunk = true;
    else if (/^(Binary files .* differ|GIT binary patch)/.test(line)) binary = true;
    else if (inHunk && (line.startsWith('+') || line.startsWith('-'))) lines += 1;
  }
  end();
  return { files: [...files], lines, binary, unreadable };
}

export function reviewLevel(diff: DiffStat): { level: ReviewLevel; reason: string } {
  if (!diff.files.length) return { level: 'both', reason: 'no diff to read' };
  if (diff.unreadable) return { level: 'both', reason: 'a file header could not be read' };
  if (diff.files.every(isDoc)) return { level: 'none', reason: 'documentation only' };
  if (diff.binary) return { level: 'both', reason: 'a binary file changed' };
  const risky = diff.files.filter(path => !isDoc(path)).find(path => RISKY.test(path) || !ORDINARY.test(path));
  if (risky) return { level: 'both', reason: `${risky} is not ordinary source or tests, or is permission, policy, consent, merge-gate or rule code` };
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
