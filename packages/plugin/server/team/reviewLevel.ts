// How many reviewers a pull request needs before it merges, decided from its diff and never from what an agent says about it.
// `gh pr diff <n> | agent-teams review-level` prints it; the orchestrator's and the coders' rules say to ask it. Which files are
// documentation, tests, low-risk code or always sensitive comes from the team's review-level.json (reviewConfig.ts), else a built-in default.
//   none: only documentation changed, so the coder merges on its own.
//   one:  a small change (the config's lineLimit or fewer changed lines of code, tests not counted) in files the config calls low-risk,
//         tests or documentation, none of them sensitive: one reviewer of the pair approves, on a short brief.
//   both: everything else, as before. Whatever the check cannot read (no diff, a truncated patch, a binary file, a mode change, a
//         config that is missing or invalid) is `both`.

import { DEFAULT_REVIEW_CONFIG, fileClassifier, type LoadedConfig, type ReviewConfig } from './reviewConfig';

export type ReviewLevel = 'none' | 'one' | 'both';

export interface DiffStat {
  files: string[];
  lines: number;
  /** The paths each file record names and the lines it changes: what the code lines are counted from. */
  records: { paths: string[]; lines: number }[];
  binary: boolean;
  /** A mode or file-type change (a symlink, an executable bit): never prose and never small. */
  mode: boolean;
  /** Anything the parser could not account for: a header it could not read, a file record with no change in it, a rename with one side, a hunk shorter than it says. Never guessed at. */
  unreadable: boolean;
}

/** What the reviewer of a small diff is told: the task carries the directive and the criteria, this is the rest. */
export const SHORT_BRIEF = 'Short brief: review only what the diff changes against the criteria; do not rerun the full suite; answer in at most five lines (verdict, the evidence for it, any criterion that fails).';

interface FileRecord {
  a: string;
  b: string;
  paths: Set<string>;
  lines: number;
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
  const records: DiffStat['records'] = [];
  const close = () => {
    if (oldLeft || newLeft) unreadable = true;
    oldLeft = newLeft = 0;
    if (record) {
      if (!record.change) unreadable = true;
      if ((record.from === undefined) !== (record.to === undefined)) unreadable = true;
      if (record.a !== record.b && (record.from !== record.a || record.to !== record.b)) unreadable = true;
      records.push({ paths: [...record.paths], lines: record.lines });
    }
    record = undefined;
    inBinary = false;
  };
  const path = (value: string) => {
    if (value.startsWith('"')) unreadable = true;
    else {
      files.add(value);
      record?.paths.add(value);
    }
  };
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      close();
      const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (!header) unreadable = true;
      else {
        record = { a: header[1]!, b: header[2]!, paths: new Set(), lines: 0, change: false };
        path(header[1]!);
        path(header[2]!);
      }
    } else if (!record) {
      if (line !== '') unreadable = true;
    } else if (oldLeft || newLeft) {
      if (line.startsWith('+')) { newLeft -= 1; lines += 1; record.lines += 1; record.change = true; }
      else if (line.startsWith('-')) { oldLeft -= 1; lines += 1; record.lines += 1; record.change = true; }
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
    } else if (/^(old|new) mode /.test(line)) mode = true;
    else if (/^index \S+ (\d+)$/.test(line)) { if (!/ 100644$/.test(line)) mode = true; }
    else if (/^(new|deleted) file mode /.test(line)) { if (!/ 100644$/.test(line)) mode = true; }
    else if (!/^(index |similarity index |dissimilarity index )/.test(line)) unreadable = true;
  }
  close();
  return { files: [...files], lines, records, binary, mode, unreadable };
}

export function reviewLevel(diff: DiffStat, config: ReviewConfig = DEFAULT_REVIEW_CONFIG): { level: ReviewLevel; reason: string } {
  if (!diff.files.length) return { level: 'both', reason: 'no diff to read' };
  if (diff.unreadable) return { level: 'both', reason: 'the diff could not be read in full (a header, a hunk or a rename record is incomplete)' };
  if (diff.binary) return { level: 'both', reason: 'a binary file changed' };
  if (diff.mode) return { level: 'both', reason: 'a file mode or type changed' };
  const classOf = fileClassifier(config);
  const classes = new Map(diff.files.map(path => [path, classOf(path)] as const));
  const sensitive = [...classes].find(([, kind]) => kind === 'sensitive');
  if (sensitive) return { level: 'both', reason: `${sensitive[0]} is sensitive (permission, policy, consent, CI, lockfile, standing rule or a name the team listed)` };
  const other = [...classes].find(([, kind]) => kind === 'other');
  if (other) return { level: 'both', reason: `${other[0]} is not documentation, a test or low-risk code in the config` };
  if ([...classes.values()].every(kind => kind === 'doc')) return { level: 'none', reason: 'documentation only' };
  const code = diff.records.filter(record => record.paths.some(path => classes.get(path) === 'low')).reduce((sum, record) => sum + record.lines, 0);
  if (code > config.lineLimit) return { level: 'both', reason: `${code} changed lines of code (tests and documentation not counted), more than ${config.lineLimit}` };
  return { level: 'one', reason: `${code} changed lines of code, ${diff.lines - code} of tests or documentation not counted, in ${diff.files.length} files, none of them sensitive` };
}

/** The CLI's answer for a diff read from stdin, decided with `loaded` (the team's config, the default, or the error that makes it `both`). */
export function describeReviewLevel(text: string, json: boolean, loaded: LoadedConfig = { config: DEFAULT_REVIEW_CONFIG, source: 'the built-in default' }): string {
  const diff = parseDiff(text);
  const { level, reason } = loaded.error ? { level: 'both' as const, reason: `the config could not be used: ${loaded.error}` } : reviewLevel(diff, loaded.config);
  if (json) return `${JSON.stringify({ level, reason, config: loaded.source, lines: diff.lines, files: diff.files })}\n`;
  const who = { none: 'no reviewer: the coder merges', one: 'one reviewer of the pair approves the exact head', both: 'both reviewers of the pair approve the exact head' }[level];
  return `${level}: ${who} (${reason})\nconfig: ${loaded.source}\n${level === 'one' ? `${SHORT_BRIEF}\n` : ''}`;
}
