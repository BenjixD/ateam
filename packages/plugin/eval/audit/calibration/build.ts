// Builds the calibration repo and the review tasks on disk, and reads reviewers' outputs back. The only calibration module that
// touches files; the manifest of defects is never copied into the repo or the tasks.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARMS, PRS, type Arm, type Pr } from './manifest';
import { DEFAULT_REVIEWERS, RUN_FILE, runFileName, type Run } from './score';
import { CHANGE_BRANCH, reviewTask } from './tasks';

/** Next to this file, or (when esbuild bundled it into eval-dist/) under the plugin folder, where run.sh runs it from. */
const FIXTURE = [join(dirname(fileURLToPath(import.meta.url)), 'fixture'), join(process.cwd(), 'eval', 'audit', 'calibration', 'fixture')].find(dir => existsSync(join(dir, 'base'))) ?? join(dirname(fileURLToPath(import.meta.url)), 'fixture');

/** The base of the fixture repo: the queue client, the effects and the audit consumer with its tests. The goal-spec eval starts from it. */
export const baseFixture = (): string => join(FIXTURE, 'base');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=calibration', '-c', 'user.email=calibration@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });

export interface PreparedRun { id: string; arm: Arm; pr: Pr; /** What a reviewer is given: only this folder. */ dir: string; repo: string; task: string }

export interface Matrix {
  /** The reviewers each run must be done by, the arms and the PRs: every combination needs an output. */
  reviewers: string[];
  arms: readonly Arm[];
  prs: readonly Pr[];
  /** Fixed before the reviews: S1+anchor may miss this much more than S1. */
  margin: number;
  runs: Array<{ id: string; arm: Arm; pr: Pr; output: string[] }>;
}

/** One run's folder: `repo/` is a fresh `git init` with `main` (the base, one commit) and `change` (the PR on top, one commit) and no history of the fixture, and `task.md`. */
export function buildRun(dir: string, arm: Arm, pr: Pr, fixture: string = FIXTURE): { repo: string; task: string } {
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  cpSync(join(fixture, 'base'), repo, { recursive: true });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base: queue client, effects and the audit consumer');
  git(repo, 'checkout', '-q', '-b', CHANGE_BRANCH);
  cpSync(join(fixture, pr === 'pr-seeded' ? 'seeded' : 'clean'), repo, { recursive: true });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'Notification consumer on the queue');
  git(repo, 'checkout', '-q', 'main');
  const task = join(dir, 'task.md');
  writeFileSync(task, `${reviewTask(arm, pr, repo)}\n`);
  return { repo, task };
}

/** The matrix (which run is which arm and PR, and the output each reviewer owes) without building anything. `newId` names the runs. */
export function plan(options: { reviewers?: string[]; margin?: number; newId?: () => string } = {}): Matrix {
  const reviewers = options.reviewers ?? DEFAULT_REVIEWERS;
  let n = 0;
  const newId = options.newId ?? (() => `r${++n}`);
  const runs = ARMS.flatMap(arm => PRS.map(pr => ({ id: newId(), arm, pr })));
  return { reviewers, arms: ARMS, prs: PRS, margin: options.margin ?? 0.2, runs: runs.map(run => ({ ...run, output: reviewers.map(reviewer => runFileName(reviewer, run.arm, run.pr)) })) };
}

/**
 * One isolated run per arm and PR, `<out>/runs/r1..r6/` (see `buildRun`). The key that says which run is which arm and PR is
 * `<out>/matrix.json`, outside the runs. Give a reviewer only its run's folder, outside this checkout, in a fresh context.
 */
export function prepare(out: string, options: { fixture?: string; reviewers?: string[]; margin?: number; /** false: do not write matrix.json (the caller holds the key and writes it after the reviews). */ writeKey?: boolean } = {}): { runs: PreparedRun[]; matrix: Matrix; matrixFile: string } {
  const matrix = plan(options);
  const runs: PreparedRun[] = matrix.runs.map(entry => {
    const dir = join(out, 'runs', entry.id);
    return { id: entry.id, arm: entry.arm, pr: entry.pr, dir, ...buildRun(dir, entry.arm, entry.pr, options.fixture) };
  });
  const matrixFile = join(out, 'matrix.json');
  if (options.writeKey !== false) writeFileSync(matrixFile, `${JSON.stringify(matrix, null, 2)}\n`);
  return { runs, matrix, matrixFile };
}

/** The outputs in a folder, named `<reviewer>__<arm>__<pr>[__n].md`. */
export function loadRuns(dir: string): Run[] {
  if (!existsSync(dir)) throw new Error(`No such folder: ${dir}`);
  return readdirSync(dir).flatMap(file => {
    const match = file.match(RUN_FILE);
    return match ? [{ reviewer: match[1]!, arm: match[2] as Run['arm'], pr: match[3] as Run['pr'], output: readFileSync(join(dir, file), 'utf8') }] : [];
  });
}
