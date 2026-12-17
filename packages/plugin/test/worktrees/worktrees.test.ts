import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { appendHistory, createMemberWorktree, planWorktree, realPath, removeWorktree, worktreeBlocker } from '../../server/worktrees';
import { fakePaseo } from '../helpers/fakes';
import { commitFile, git, makeRepo, type TestRepo } from '../helpers/repo';

let root: string;
let r: TestRepo;
beforeEach(() => {
  root = realPath(mkdtempSync(join(tmpdir(), 'agent-teams-wt-')));
  r = makeRepo(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A member's worktree as the plugin records it, made on `feat/<label>` with git. */
const worktreeFor = (label: string) => {
  const path = join(r.worktrees, label);
  git(r.repo, 'worktree', 'add', '-b', `feat/${label}`, path);
  return { path: realPath(path), branch: `feat/${label}`, repo: r.repo };
};

describe('worktree naming', () => {
  test('feat/<label> on a worktree called <label>, from the HEAD of the directory', async () => {
    const plan = await planWorktree({ directory: r.repo, label: 'Coder 1', teamName: 'Big change' });
    expect(plan).toMatchObject({ repo: r.repo, slug: 'coder-1', branch: 'feat/coder-1', existing: false, base: git(r.repo, 'rev-parse', 'HEAD').trim() });
  });

  test('a taken branch or worktree name moves on to <team>-<label>; a branch is never silently reused', async () => {
    git(r.repo, 'branch', 'feat/coder');
    expect(await planWorktree({ directory: r.repo, label: 'coder', teamName: 'Big change' })).toMatchObject({ slug: 'big-change-coder', branch: 'feat/big-change-coder' });
    git(r.repo, 'worktree', 'add', '-b', 'other', join(r.worktrees, 'reviewer'));
    expect(await planWorktree({ directory: r.repo, label: 'reviewer', teamName: 'Big change' })).toMatchObject({ slug: 'big-change-reviewer', branch: 'feat/big-change-reviewer' });
  });

  test('fails with the reasons when every name is taken', async () => {
    git(r.repo, 'branch', 'feat/coder');
    git(r.repo, 'branch', 'feat/big-change-coder');
    await expect(planWorktree({ directory: r.repo, label: 'coder', teamName: 'Big change' })).rejects.toThrow(/branch feat\/coder exists; branch feat\/big-change-coder exists/);
  });

  test('a member coming back checks out its own branch, which must exist and be free', async () => {
    git(r.repo, 'branch', 'feat/coder');
    expect(await planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', branch: 'feat/coder' })).toMatchObject({ slug: 'coder', branch: 'feat/coder', existing: true });
    await expect(planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', branch: 'feat/gone' })).rejects.toThrow(/feat\/gone of coder is gone/);
    git(r.repo, 'worktree', 'add', join(r.worktrees, 'coder'), 'feat/coder');
    await expect(planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', branch: 'feat/coder' })).rejects.toThrow(/already checked out/);
  });

  describe('continuing an existing branch (continueBranch)', () => {
    test('a local branch is checked out as it is', async () => {
      git(r.repo, 'branch', 'fix/login');
      expect(await planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', continueBranch: 'fix/login' })).toMatchObject({ slug: 'coder', branch: 'fix/login', existing: true });
    });

    test('a branch only on origin (a pull request\'s head) is fetched and made a local branch that tracks it', async () => {
      git(r.repo, 'checkout', '-q', '-b', 'pr/42');
      commitFile(r.repo, 'pr.txt', true);
      git(r.repo, 'checkout', '-q', 'main');
      git(r.repo, 'branch', '-D', 'pr/42');
      git(r.repo, 'update-ref', '-d', 'refs/remotes/origin/pr/42');
      const plan = await planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', continueBranch: 'origin/pr/42' });
      expect(plan).toMatchObject({ branch: 'pr/42', existing: true });
      expect(git(r.repo, 'rev-parse', '--abbrev-ref', 'pr/42@{upstream}').trim()).toBe('origin/pr/42');
      expect(git(r.repo, 'show', 'pr/42:pr.txt')).toBe('pr.txt\n');
    });

    test('refuses the default branch, a branch that is nowhere, a bad name, and one checked out elsewhere', async () => {
      await expect(planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', continueBranch: 'main' })).rejects.toThrow(/default branch/);
      await expect(planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', continueBranch: 'feat/nowhere' })).rejects.toThrow(/neither in .* nor on its origin/);
      await expect(planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', continueBranch: 'bad..name' })).rejects.toThrow(/not a branch name/);
      git(r.repo, 'worktree', 'add', '-q', '-b', 'fix/busy', join(r.worktrees, 'elsewhere'));
      await expect(planWorktree({ directory: r.repo, label: 'coder', teamName: 'p', continueBranch: 'fix/busy' })).rejects.toThrow(/already checked out in .*elsewhere/);
    });
  });

  test('fails for a directory that is not a git repository, a missing one, and a bare repository', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    await expect(planWorktree({ directory: plain, label: 'a', teamName: 'p' })).rejects.toThrow(/not in a git repository/);
    await expect(planWorktree({ directory: join(root, 'nope'), label: 'a', teamName: 'p' })).rejects.toThrow(/does not exist/);
    await expect(planWorktree({ directory: r.origin, label: 'a', teamName: 'p' })).rejects.toThrow(/bare repository|not in a git repository/);
  });

  test('createMemberWorktree asks Paseo for a worktree workspace with the plan, and marks it as the team\'s', async () => {
    const paseo = fakePaseo();
    paseo.worktreeRoot = r.worktrees;
    const plan = await planWorktree({ directory: r.repo, label: 'coder', teamName: 'Big change' });
    const info = await createMemberWorktree(paseo.api, plan, { teamId: 'big-change', teamName: 'Big change', label: 'coder', directory: r.repo });
    expect(info).toMatchObject({ path: realPath(join(r.worktrees, 'coder')), branch: 'feat/coder', repo: r.repo, workspaceId: 'wks_1' });
    expect(paseo.calls.workspaceCreate[0]).toMatchObject({
      source: { kind: 'worktree', cwd: r.repo, action: 'branch-off', refName: plan.base, branchName: 'feat/coder', worktreeSlug: 'coder' },
      metadata: { team: { id: 'big-change', worktree: { label: 'coder', branch: 'feat/coder', repo: r.repo } } },
    });
    expect(git(info.path, 'branch', '--show-current').trim()).toBe('feat/coder');
  });
});

describe('worktree cleanup: why a worktree stays', () => {
  test('clean and pushed: nothing blocks, and removing it never forces and keeps the branch', async () => {
    const wt = worktreeFor('coder');
    commitFile(wt.path, 'a.txt', true);
    expect(await worktreeBlocker(wt)).toBeUndefined();
    expect(await removeWorktree('coder', wt)).toEqual({ label: 'coder', removed: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(git(r.repo, 'branch', '--list', 'feat/coder')).toContain('feat/coder');
  });

  test('uncommitted and untracked files', async () => {
    const wt = worktreeFor('coder');
    commitFile(wt.path, 'a.txt', true);
    writeFileSync(join(wt.path, 'new.txt'), 'x');
    expect(await worktreeBlocker(wt)).toBe('it has uncommitted or untracked files: commit them (or discard them) first');
    const outcome = await removeWorktree('coder', wt);
    expect(outcome.removed).toBe(false);
    expect(existsSync(join(wt.path, 'new.txt'))).toBe(true);
  });

  test('a branch that is not on origin, and one that is behind the worktree', async () => {
    const wt = worktreeFor('coder');
    commitFile(wt.path, 'a.txt', false);
    expect(await worktreeBlocker(wt)).toBe('branch feat/coder is not on origin: push it');
    git(wt.path, 'push', '-q', 'origin', 'HEAD');
    expect(await worktreeBlocker(wt)).toBeUndefined();
    commitFile(wt.path, 'b.txt', false);
    expect(await worktreeBlocker(wt)).toBe("origin's feat/coder is not at the worktree's HEAD: push it");
  });

  test('work merged into origin\'s default branch counts as pushed', async () => {
    const wt = worktreeFor('coder');
    commitFile(wt.path, 'a.txt', false);
    git(wt.path, 'push', '-q', 'origin', 'HEAD:main');
    git(r.repo, 'fetch', '-q', 'origin');
    git(r.repo, 'remote', 'set-head', 'origin', 'main');
    expect(await worktreeBlocker(wt)).toBeUndefined();
  });

  test('a locked worktree, the main checkout, another member inside, a missing repository', async () => {
    const wt = worktreeFor('coder');
    git(r.repo, 'worktree', 'lock', wt.path);
    expect(await worktreeBlocker(wt)).toBe('the worktree is locked');
    git(r.repo, 'worktree', 'unlock', wt.path);
    expect(await worktreeBlocker(wt, { otherDirectories: [join(wt.path, 'sub')] })).toMatch(/^another member works in it/);
    expect(await worktreeBlocker({ path: r.repo, branch: 'main', repo: r.repo })).toBe('it is not a linked worktree of its repository');
    expect(await worktreeBlocker({ ...wt, repo: join(root, 'gone') })).toMatch(/is gone$/);
  });

  test('a git that fails is a reason to keep, never to remove', async () => {
    const wt = worktreeFor('coder');
    const failing = async () => ({ ok: false, stdout: '', error: 'git timed out' });
    expect(await worktreeBlocker(wt, { git: failing })).toBe('could not list the worktrees: git timed out');
  });
});

describe('HISTORY.md', () => {
  test('creates the file with its header and appends dated lines', () => {
    const dir = join(root, 'team');
    appendHistory(dir, 'Big change', 'coder retired: done', new Date(2026, 11, 14, 9, 5));
    appendHistory(dir, 'Big change', 'team ended.', new Date(2026, 11, 14, 9, 6));
    const text = readFileSync(join(dir, 'HISTORY.md'), 'utf8');
    expect(text).toContain('# Big change — history');
    expect(text).toContain('- 2026-12-14 09:05 coder retired: done\n- 2026-12-14 09:06 team ended.\n');
  });
});
