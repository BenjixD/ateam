// Builds the calibration repo and the review tasks on disk, and reads reviewers' outputs back. The only calibration module that
// touches files; the manifest of defects is never copied into the repo or the tasks.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARMS, PRS } from './manifest';
import { RUN_FILE, type Run } from './score';
import { reviewTask } from './tasks';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixture');

/** The base of the fixture repo: the queue client, the effects and the audit consumer with its tests. The goal-spec eval starts from it. */
export const baseFixture = (): string => join(FIXTURE, 'base');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=calibration', '-c', 'user.email=calibration@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });

/** `<out>/repo`: `main` is the base, `pr-seeded` and `pr-clean` each one commit on top. `<out>/tasks/<arm>__<pr>.md`: the review task of each arm. */
export function prepare(out: string, fixture = FIXTURE): { repo: string; tasks: string[] } {
  const repo = join(out, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  cpSync(join(fixture, 'base'), repo, { recursive: true });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base: queue client, effects and the audit consumer');
  for (const pr of PRS) {
    git(repo, 'checkout', '-q', '-b', pr, 'main');
    cpSync(join(fixture, pr === 'pr-seeded' ? 'seeded' : 'clean'), repo, { recursive: true });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'Notification consumer on the queue');
    git(repo, 'checkout', '-q', 'main');
  }
  const tasksDir = join(out, 'tasks');
  mkdirSync(tasksDir, { recursive: true });
  const tasks: string[] = [];
  for (const arm of ARMS) for (const pr of PRS) {
    const file = join(tasksDir, `${arm}__${pr}.md`);
    writeFileSync(file, `${reviewTask(arm, pr, repo)}\n`);
    tasks.push(file);
  }
  return { repo, tasks };
}

/** The outputs in a folder, named `<reviewer>__<arm>__<pr>[__n].md`. */
export function loadRuns(dir: string): Run[] {
  if (!existsSync(dir)) throw new Error(`No such folder: ${dir}`);
  return readdirSync(dir).flatMap(file => {
    const match = file.match(RUN_FILE);
    return match ? [{ reviewer: match[1]!, arm: match[2] as Run['arm'], pr: match[3] as Run['pr'], output: readFileSync(join(dir, file), 'utf8') }] : [];
  });
}
