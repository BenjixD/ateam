// G11 (pstack B8, rewritten): scripts/worktree-audit.mjs lists every worktree with size, idle time, merged, uncommitted work, PR state and owner, and prints
// the commands a person could run. It runs nothing that changes anything.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { audit, bucketOf, format, owners, parseArgs, parseWorktrees, runCommand, suggestion, type AuditRow } from '../../../../scripts/worktree-audit.mjs';

const DAY = 86_400_000;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

let root: string;
let repo: string;
let wt: string;
let teams: string;
const fakeGh = (prs: Record<string, { number: number; state: string; url: string }>) => (cmd: string, args: string[], cwd?: string) => {
  if (cmd !== 'gh') return runCommand(cmd, args, cwd);
  const pr = prs[args[args.indexOf('--head') + 1]];
  return JSON.stringify(pr ? [pr] : []);
};
const rowOf = (rows: AuditRow[], name: string) => rows.find(row => row.path.endsWith(`/${name}`))!;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-wt-'));
  repo = join(root, 'repo');
  wt = join(root, 'repo-wt');
  teams = join(root, 'teams');
  mkdirSync(repo);
  mkdirSync(wt);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  // merged: at main's tip, clean.
  git(repo, 'worktree', 'add', '-q', join(wt, 'merged'), '-b', 'feat/merged');
  // wip: a tracked file changed. scratch: an untracked file.
  git(repo, 'worktree', 'add', '-q', join(wt, 'wip'), '-b', 'feat/wip');
  writeFileSync(join(wt, 'wip', 'a.txt'), 'changed\n');
  git(repo, 'worktree', 'add', '-q', join(wt, 'scratch'), '-b', 'feat/scratch');
  writeFileSync(join(wt, 'scratch', 'notes.txt'), 'x\n');
  // squashed: a commit pushed, its pull request merged (so not an ancestor of main).
  git(repo, 'worktree', 'add', '-q', join(wt, 'squashed'), '-b', 'feat/squashed');
  writeFileSync(join(wt, 'squashed', 'b.txt'), 'b\n');
  git(join(wt, 'squashed'), 'add', '.');
  git(join(wt, 'squashed'), 'commit', '-qm', 'work');
  git(join(wt, 'squashed'), 'push', '-q', 'origin', 'feat/squashed');
  // unpushed: a commit nobody has seen.
  git(repo, 'worktree', 'add', '-q', join(wt, 'unpushed'), '-b', 'feat/unpushed');
  writeFileSync(join(wt, 'unpushed', 'c.txt'), 'c\n');
  git(join(wt, 'unpushed'), 'add', '.');
  git(join(wt, 'unpushed'), 'commit', '-qm', 'local only');
  // owned: a roster member's worktree.
  git(repo, 'worktree', 'add', '-q', join(wt, 'owned'), '-b', 'feat/owned');
  // gone: its directory was deleted by hand.
  git(repo, 'worktree', 'add', '-q', join(wt, 'gone'), '-b', 'feat/gone');
  rmSync(join(wt, 'gone'), { recursive: true });
  // a copy whose worktree registration is gone.
  mkdirSync(join(wt, 'leftover'));
  writeFileSync(join(wt, 'leftover', '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'leftover')}\n`);
  writeFileSync(join(wt, 'leftover', 'big.bin'), 'x'.repeat(5000));
  // a folder of another repository next to them: not ours.
  mkdirSync(join(wt, 'elsewhere'));
  mkdirSync(join(wt, 'elsewhere', '.git'));
  mkdirSync(join(teams, 'team-1'), { recursive: true });
  writeFileSync(join(teams, 'team-1', 'team.json'), JSON.stringify({ name: 'big-change', members: [{ label: 'coder-1', worktree: { path: join(wt, 'owned'), branch: 'feat/owned' } }], charter: { members: [{ label: 'coder-9', state: 'retired', checkout: { path: join(wt, 'merged'), branch: 'feat/merged' } }] } }));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const everything = () => audit({ repo, base: 'main', teamsDir: teams, run: fakeGh({ 'feat/squashed': { number: 7, state: 'MERGED', url: 'https://example/7' } }), now: Date.now() + 10 * DAY });

describe('the audit of a real repository', () => {
  test('each worktree gets size, idle days, merge state, work not committed, PR state, owner, and a bucket that is advice', () => {
    const result = everything();
    const bucket = (name: string) => rowOf(result.rows, name).bucket;
    expect(result.rows[0]).toMatchObject({ main: true, bucket: 'main' });
    expect(bucket('merged')).toBe('safe');
    expect(bucket('wip')).toBe('hold-wip');
    expect(rowOf(result.rows, 'wip')).toMatchObject({ wip: 1, scratch: 0 });
    expect(bucket('scratch')).toBe('safe-after-scratch');
    expect(rowOf(result.rows, 'scratch')).toMatchObject({ scratch: 1, wip: 0, merged: true });
    expect(bucket('squashed')).toBe('safe');
    expect(rowOf(result.rows, 'squashed')).toMatchObject({ merged: false, pr: { number: 7, state: 'MERGED' } });
    expect(bucket('unpushed')).toBe('hold-unpushed');
    expect(rowOf(result.rows, 'unpushed').unpushed).toBe(1);
    expect(bucket('owned')).toBe('in-use');
    expect(bucket('gone')).toBe('prune');
    expect(rowOf(result.rows, 'merged')).toMatchObject({ idleDays: expect.any(Number), sizeKb: expect.any(Number) });
    expect(rowOf(result.rows, 'merged').idleDays).toBeGreaterThanOrEqual(10);
    expect(result.mergedBranches).toBeGreaterThanOrEqual(3);
  });

  test('a worktree is owned by the member whose team.json names it; one that is on the roster is in use', () => {
    expect(owners(teams).get(join(wt, 'owned'))).toBeUndefined();
    const map = new Map([...owners(teams)].map(([path, owner]) => [path.replace('/private', ''), owner]));
    expect(map.get(join(wt, 'owned').replace('/private', ''))).toEqual({ team: 'big-change', label: 'coder-1', state: 'on the roster' });
    expect(map.get(join(wt, 'merged').replace('/private', ''))).toEqual({ team: 'big-change', label: 'coder-9', state: 'retired' });
    const result = everything();
    expect(rowOf(result.rows, 'owned')).toMatchObject({ owner: { label: 'coder-1' }, bucket: 'in-use' });
    expect(rowOf(result.rows, 'merged').owner).toMatchObject({ label: 'coder-9', state: 'retired' });
  });

  test('a checkout of this repository whose registration is gone is an orphan, with its size; a folder of another repository is not listed', () => {
    const rows = everything().rows;
    expect(rows.filter(row => row.bucket === 'orphan').map(row => row.path.split('/').pop())).toEqual(['leftover']);
    expect(rowOf(rows, 'leftover').sizeKb).toBeGreaterThan(0);
  });

  test('a worktree touched in the last day is "recent", whatever else it is', () => {
    const result = audit({ repo, base: 'main', teamsDir: teams, gh: false });
    expect(rowOf(result.rows, 'merged').bucket).toBe('recent');
    expect(rowOf(result.rows, 'squashed').bucket).toBe('recent');
    expect(rowOf(result.rows, 'wip').bucket).toBe('hold-wip');
  });

  test('it only reads: every directory is still there, no branch is gone, and the report prints the commands without running them', () => {
    const before = git(repo, 'worktree', 'list', '--porcelain');
    const branches = git(repo, 'branch', '--format=%(refname:short)');
    const result = everything();
    const text = format(result);
    expect(text).toContain(`git -C ${result.repo} worktree remove ${rowOf(result.rows, 'merged').path}`);
    expect(text).toContain(`git -C ${result.repo} worktree remove --force ${rowOf(result.rows, 'scratch').path}`);
    expect(text).toContain('worktree prune');
    expect(text).toContain(`rm -rf ${rowOf(result.rows, 'leftover').path}`);
    expect(text).toContain('nothing here has been run');
    expect(text).not.toContain(`worktree remove ${rowOf(result.rows, 'wip').path}`);
    expect(text).not.toContain(`worktree remove ${rowOf(result.rows, 'unpushed').path}`);
    expect(text).not.toContain(`worktree remove ${rowOf(result.rows, 'owned').path}`);
    for (const name of ['merged', 'wip', 'scratch', 'squashed', 'unpushed', 'owned', 'leftover']) expect(existsSync(join(wt, name))).toBe(true);
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
    expect(git(repo, 'branch', '--format=%(refname:short)')).toBe(branches);
  });

  test('a directory that is not a repository is said so; --no-gh does not call gh', () => {
    expect(() => audit({ repo: root, base: 'main', teamsDir: teams })).toThrow(/not a git repository/);
    const calls: string[] = [];
    audit({ repo, base: 'main', teamsDir: teams, gh: false, run: (cmd, args, cwd) => { calls.push(cmd); return runCommand(cmd, args, cwd); } });
    expect(calls).not.toContain('gh');
  });
});

describe('the parts', () => {
  test('git worktree list --porcelain is read into rows', () => {
    const rows = parseWorktrees('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/a\nHEAD def\ndetached\n\nworktree /w/b\nHEAD 123\nbranch refs/heads/x\nprunable gitdir file points to non-existent location\n');
    expect(rows).toEqual([
      { path: '/r', head: 'abc', branch: 'main', detached: false, bare: false, prunable: false },
      { path: '/w/a', head: 'def', branch: undefined, detached: true, bare: false, prunable: false },
      { path: '/w/b', head: '123', branch: 'x', detached: false, bare: false, prunable: true },
    ]);
  });

  test('buckets: the work that cannot be recovered and the member still using it outrank "merged"', () => {
    const base = { merged: true, wip: 0, scratch: 0, unpushed: 0, idleDays: 30 };
    expect(bucketOf({ ...base })).toBe('safe');
    expect(bucketOf({ ...base, wip: 2 })).toBe('hold-wip');
    expect(bucketOf({ ...base, owner: { team: 't', label: 'c', state: 'on the roster' } })).toBe('in-use');
    expect(bucketOf({ ...base, merged: false, unpushed: 3 })).toBe('hold-unpushed');
    expect(bucketOf({ ...base, merged: false, pr: { number: 1, state: 'CLOSED', url: '' } })).toBe('check-closed-pr');
    expect(bucketOf({ ...base, merged: false })).toBe('keep-unmerged');
    expect(bucketOf({ ...base, idleDays: 0 })).toBe('recent');
  });

  test('only safe rows, prunes and orphans get a command, and none of them deletes a branch', () => {
    for (const bucket of ['main', 'in-use', 'hold-wip', 'hold-unpushed', 'recent', 'check-closed-pr', 'keep-unmerged'] as const) expect(suggestion({ bucket, path: '/w' } as AuditRow, '/r')).toBeUndefined();
    for (const bucket of ['safe', 'safe-after-scratch', 'prune', 'orphan'] as const) expect(suggestion({ bucket, path: '/w', scratch: 1 } as AuditRow, '/r')).not.toMatch(/branch -[dD]/);
  });

  test('the command line: base, teams folder, no gh, json, the repository', () => {
    expect(parseArgs(['-b', 'origin/dev', '--teams', '/t', '--no-gh', '--json', '/some/repo'])).toMatchObject({ base: 'origin/dev', teamsDir: '/t', gh: false, json: true, repo: '/some/repo' });
    expect(parseArgs([]).gh).toBe(true);
  });

  test('the script says it is a rewrite, pins the pstack commit and carries the precedence line', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(new URL('../../../../scripts/worktree-audit.mjs', import.meta.url), 'utf8');
    expect(text).toContain('pinned at aa9d1df');
    expect(text).toContain('No code is taken from it');
    expect(text).toContain('Team rules win. If this text differs from your charter, your task, the orchestrator\'s rules, the test limits or the allowed model list, follow those and tell the orchestrator.');
    expect(text).not.toMatch(/rmSync|unlinkSync|rmdirSync|'worktree', 'remove'|'branch', '-[dD]'/);
  });
});
