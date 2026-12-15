// A real git repository with a bare repository as its `origin`, for the worktree tests: no network, nothing outside the folder.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The tests' git ignores the machine's own configuration (hooks that scan every push, URL rewrites): hermetic, and faster.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

export interface TestRepo {
  /** The main checkout, on `main`, pushed. */
  repo: string;
  origin: string;
  /** Where fake worktrees are made. */
  worktrees: string;
}

export function makeRepo(root: string): TestRepo {
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const worktrees = join(root, 'worktrees');
  mkdirSync(worktrees, { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', repo);
  for (const [key, value] of [['user.email', 't@t'], ['user.name', 't']]) git(repo, 'config', key, value);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  return { repo, origin, worktrees };
}

/** Commits a file in `dir` (a checkout or worktree) and, with `push`, pushes its branch. */
export function commitFile(dir: string, name: string, push: boolean): void {
  writeFileSync(join(dir, name), `${name}\n`);
  git(dir, 'add', name);
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', `add ${name}`);
  if (push) git(dir, 'push', '-q', 'origin', 'HEAD');
}
