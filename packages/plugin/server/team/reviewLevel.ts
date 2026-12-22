// How many reviewers a pull request needs before it merges, decided from its diff and never from what an agent says about it.
// `gh pr diff <n> | agent-teams review-level` prints it; the orchestrator's and the coders' rules say to ask it.
//   none: only documentation changed, so the coder merges on its own.
//   one:  a small change (SMALL_DIFF_LINES or fewer changed lines, tests included) that touches no permission, policy, consent,
//         merge-gate or standing-rule file: one reviewer of the pair approves, on a short brief.
//   both: everything else, as before. Whatever the check cannot read (no diff, a truncated patch, a binary file, a mode change) is `both`.

export type ReviewLevel = 'none' | 'one' | 'both';

export const SMALL_DIFF_LINES = 100;

export interface DiffStat {
  files: string[];
  lines: number;
  binary: boolean;
  /** A mode or file-type change (a symlink, an executable bit): never prose and never small. */
  mode: boolean;
  /** Anything the parser could not account for: a header it could not read, a file record with no change in it, a rename with one side, a hunk shorter than it says. Never guessed at. */
  unreadable: boolean;
}

/** What the reviewer of a small diff is told: the task carries the directive and the criteria, this is the rest. */
export const SHORT_BRIEF = 'Short brief: review only what the diff changes against the criteria; do not rerun the full suite; answer in at most five lines (verdict, the evidence for it, any criterion that fails).';

/** Documentation: Markdown under docs/, and the README-like files. Nothing else is `none`, so a new kind of file is never skipped by default. */
const DOC = /^docs\/.+\.md$|(^|\/)(README|OVERVIEW|CHANGELOG|CONTRIBUTING|NOTICE)(\.md)?$/i;
/** Code that may be `one`: tests, and source known to hold neither permission, policy, consent nor standing rules. Anything else (setup, launch, aoo, scripts, config, the rule folders) needs both. */
const ORDINARY = /^packages\/(plugin\/(test|eval)\/.+\.tsx?|plugin\/server\/(compaction|inbox|metrics|worktrees)\/.+\.ts|plugin\/server\/team\/(census|health|hungFile|windows|briefCheck)\.ts|tui\/(src|test)\/.+\.tsx?)$/;
/** Names that mark permission, policy, consent, merge-gate or standing-rule code, wherever it is. */
const RISKY = /(^|\/)team\/tools\.ts$|permission|policy|consent|confirm|approv|explicit|shellcommands|prreview|reviewlevel|amend|identity|signin|auth|gate|merge|grant|ownpaths|destination|allowed|charter|packrules|budget|prompt|tasktools|taskservice|rolekind|retire|adopt/i;

const RULE_FOLDER = /(^|\/)(agents|skills|templates|pack|aoo)\//;
const isDoc = (path: string): boolean => DOC.test(path) && !RULE_FOLDER.test(path);

interface FileRecord {
  a: string;
  b: string;
  change: boolean;
  from?: string;
  to?: string;
}

/**
 * The files and changed lines of a unified diff (`git diff`, `gh pr diff`). Every path a record names counts. Each hunk is
 * counted against the lengths in its header, so a truncated patch is unreadable and not small.
 */
export function parseDiff(text: string): DiffStat {
  const files = new Set<string>();
  let lines = 0;
  let binary = false;
  let mode = false;
  let unreadable = false;
  let record: FileRecord | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let inBinary = false;
  const close = () => {
    if (oldLeft || newLeft) unreadable = true;
    oldLeft = newLeft = 0;
    if (record) {
      if (!record.change) unreadable = true;
      if ((record.from === undefined) !== (record.to === undefined)) unreadable = true;
      if (record.a !== record.b && (record.from !== record.a || record.to !== record.b)) unreadable = true;
    }
    record = undefined;
    inBinary = false;
  };
  const path = (value: string) => {
    if (value.startsWith('"')) unreadable = true;
    else files.add(value);
  };
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      close();
      const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (!header) unreadable = true;
      else {
        record = { a: header[1]!, b: header[2]!, change: false };
        path(header[1]!);
        path(header[2]!);
      }
    } else if (!record) {
      if (line !== '') unreadable = true;
    } else if (oldLeft || newLeft) {
      if (line.startsWith('+')) { newLeft -= 1; lines += 1; }
      else if (line.startsWith('-')) { oldLeft -= 1; lines += 1; }
      else if (line.startsWith(' ') || line === '') { oldLeft -= 1; newLeft -= 1; }
      else if (!line.startsWith('\\')) unreadable = true;
      if (oldLeft < 0 || newLeft < 0) unreadable = true;
    } else if (inBinary || line === '' || line.startsWith('\\')) {
      continue;
    } else if (line.startsWith('@@')) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) unreadable = true;
      else {
        oldLeft = Number(hunk[1] ?? 1);
        newLeft = Number(hunk[2] ?? 1);
        record.change = true;
      }
    } else if (/^Binary files .* differ$/.test(line)) { binary = true; record.change = true; }
    else if (line === 'GIT binary patch') { binary = true; record.change = true; inBinary = true; }
    else if (/^(---|\+\+\+) /.test(line)) {
      const name = line.slice(4).replace(/\t.*$/, '');
      if (name !== '/dev/null') path(name.replace(/^[ab]\//, ''));
    } else if (/^(rename|copy) (from|to) /.test(line)) {
      const value = line.replace(/^(rename|copy) (from|to) /, '');
      path(value);
      if (/^(rename|copy) from /.test(line)) record.from = value;
      else record.to = value;
      record.change = true;
    } else if (/^(old|new) mode /.test(line)) mode = true;
    else if (/^index \S+ (\d+)$/.test(line)) { if (!/ 100644$/.test(line)) mode = true; }
    else if (/^(new|deleted) file mode /.test(line)) { if (!/ 100644$/.test(line)) mode = true; }
    else if (!/^(index |similarity index |dissimilarity index )/.test(line)) unreadable = true;
  }
  close();
  return { files: [...files], lines, binary, mode, unreadable };
}

export function reviewLevel(diff: DiffStat): { level: ReviewLevel; reason: string } {
  if (!diff.files.length) return { level: 'both', reason: 'no diff to read' };
  if (diff.unreadable) return { level: 'both', reason: 'the diff could not be read in full (a header, a hunk or a rename record is incomplete)' };
  if (diff.binary) return { level: 'both', reason: 'a binary file changed' };
  if (diff.mode) return { level: 'both', reason: 'a file mode or type changed' };
  if (diff.files.every(isDoc)) return { level: 'none', reason: 'documentation only' };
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
