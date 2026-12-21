// R8: scripts/worktree-audit.mjs reads a repository's worktrees, branches and stray checkouts and changes nothing.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { audit, bucketOf, findBase, format, loadOwners, loadPulls, loadSessions, main, parseWorktrees, READ_ONLY_GIT, run, shellQuote, type AuditResult, type Exec } from '../../../../scripts/worktree-audit.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root: string;
let repo: string;
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (cwd: string, file: string, text: string) => { writeFileSync(join(cwd, file), text); sh(cwd, 'add', '-A'); sh(cwd, 'commit', '-qm', `edit ${file}`); };
const NOW = Date.now();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-measure-')));
  sh(root, 'init', '-q', '--bare', 'origin.git');
  repo = join(root, 'repo');
  sh(root, 'clone', '-q', 'origin.git', 'repo');
  sh(repo, 'checkout', '-qb', 'main');
  commit(repo, 'a.txt', 'a');
  sh(repo, 'push', '-q', 'origin', 'main');
  sh(repo, 'remote', 'set-head', 'origin', 'main');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const worktree = (name: string, branch: string, from = 'main') => { const path = join(root, 'wt', name); sh(repo, 'worktree', 'add', '-q', '-b', branch, path, from); return path; };
const push = (path: string, branch: string) => sh(path, 'push', '-q', 'origin', branch);

/** A repository with one worktree of each kind. */
function scene() {
  const merged = worktree('merged', 'f/merged'); push(merged, 'f/merged');
  const wip = worktree('wip', 'f/wip'); commit(wip, 'w.txt', '1'); push(wip, 'f/wip'); writeFileSync(join(wip, 'w.txt'), '2');
  const scratch = worktree('scratch', 'f/scratch'); writeFileSync(join(scratch, 'junk.txt'), 'x');
  const ahead = worktree('ahead', 'f/ahead'); push(ahead, 'f/ahead'); commit(ahead, 'x.txt', 'x');
  const squashed = worktree('squashed', 'f/squashed'); commit(squashed, 's.txt', 's'); push(squashed, 'f/squashed');
  const open = worktree('open', 'f/open'); commit(open, 'o.txt', 'o'); push(open, 'f/open');
  const closed = worktree('closed', 'f/closed'); commit(closed, 'c.txt', 'c');
  const owned = worktree('owned', 'f/owned'); commit(owned, 'q.txt', 'q'); push(owned, 'f/owned');
  const fresh = worktree('fresh', 'f/fresh'); commit(fresh, 'r.txt', 'r'); push(fresh, 'f/fresh');
  mkdirSync(join(root, 'wt', 'stray')); sh(join(root, 'wt', 'stray'), 'init', '-q');
  mkdirSync(join(root, 'wt', 'plain-folder'));
  sh(repo, 'branch', 'old-merged', 'main');
  sh(repo, 'branch', 'old-local', 'main'); sh(repo, 'checkout', '-q', 'old-local'); commit(repo, 'l.txt', 'l'); sh(repo, 'checkout', '-q', 'main');
  const pulls = new Map([['f/squashed', { number: 5, state: 'merged' }], ['f/open', { number: 6, state: 'open' }], ['f/closed', { number: 7, state: 'closed' }]]);
  const owners = new Map([[owned, { team: 'T', label: 'coder', ended: false }]]);
  const used = new Map([[fresh, NOW - 3600_000]]);
  return { paths: { merged, wip, scratch, ahead, squashed, open, closed, owned, fresh }, pulls, owners, lastUsed: (p: string) => used.get(p) };
}

const rowOf = (result: AuditResult, path: string) => result.rows.find(r => r.path === path)!;

describe('what it finds', () => {
  test('puts each worktree in its bucket, with the columns upstream had', () => {
    const s = scene();
    const result = audit({ repo, base: 'origin/main', now: NOW, pulls: s.pulls, owners: s.owners, lastUsed: s.lastUsed });
    const bucket = (path: string) => rowOf(result, path).bucket;
    expect(result.rows).toHaveLength(9);
    expect(bucket(s.paths.merged)).toBe('safe');
    expect(rowOf(result, s.paths.merged)).toMatchObject({ merged: true, dirty: 'clean', remote: 'pushed', pr: '-' });
    expect(bucket(s.paths.wip)).toBe('hold-wip');
    expect(rowOf(result, s.paths.wip).dirty).toBe('wip:1');
    expect(rowOf(result, s.paths.scratch)).toMatchObject({ dirty: 'scratch:1', merged: true, bucket: 'safe' });
    expect(rowOf(result, s.paths.ahead)).toMatchObject({ remote: 'ahead1', merged: false, bucket: 'review' });
    expect(rowOf(result, s.paths.squashed)).toMatchObject({ merged: false, pr: '#5/merged', remote: 'pushed', bucket: 'safe' });
    expect(rowOf(result, s.paths.open)).toMatchObject({ pr: '#6/open', bucket: 'hold-open-pr' });
    expect(rowOf(result, s.paths.closed)).toMatchObject({ pr: '#7/closed', remote: 'no-remote', bucket: 'review' });
    expect(rowOf(result, s.paths.owned)).toMatchObject({ owner: 'T/coder', bucket: 'hold-owned' });
    expect(rowOf(result, s.paths.fresh)).toMatchObject({ bucket: 'verify-recent-session' });
    expect(rowOf(result, s.paths.merged).sizeKb).toBeGreaterThan(0);
    expect(rowOf(result, s.paths.merged).ageDays).toBe(0);
  });

  test('lists the local branches no worktree has, and the checkouts git does not list (not a plain folder)', () => {
    const s = scene();
    const result = audit({ repo, base: 'origin/main', now: NOW, pulls: s.pulls, owners: s.owners, lastUsed: s.lastUsed });
    const branch = (name: string) => result.branches.find(b => b.name === name)!;
    expect(branch('old-merged')).toMatchObject({ state: 'merged', remote: 'local-only', bucket: 'safe' });
    expect(branch('old-local')).toMatchObject({ state: 'unmerged', bucket: 'review' });
    expect(result.branches.some(b => b.name.startsWith('f/'))).toBe(false);
    expect(result.orphans.map(o => o.path)).toEqual([join(root, 'wt', 'stray')]);
  });

  test('a team that ended does not own a worktree, and a worktree whose folder is gone is marked for `git worktree prune`', () => {
    const s = scene();
    s.owners.set(s.paths.owned, { team: 'T', label: 'coder', ended: true });
    rmSync(s.paths.closed, { recursive: true });
    const result = audit({ repo, base: 'origin/main', now: NOW, pulls: s.pulls, owners: s.owners, lastUsed: s.lastUsed });
    expect(rowOf(result, s.paths.owned).bucket).toBe('review');
    expect(rowOf(result, s.paths.owned).owner).toBe('T/coder (team ended)');
    expect(rowOf(result, s.paths.closed)).toMatchObject({ prunable: true, dirty: 'missing', sizeKb: 0 });
    expect(format(result)).toContain('git worktree prune');
  });

  test('a session older than four days does not count as recent', () => {
    const s = scene();
    const result = audit({ repo, base: 'origin/main', now: NOW, pulls: s.pulls, owners: s.owners, lastUsed: p => (p === s.paths.fresh ? NOW - 5 * 86_400_000 : undefined) });
    expect(rowOf(result, s.paths.fresh).bucket).toBe('review');
    expect(rowOf(result, s.paths.fresh).lastUsed).not.toBe('-');
  });
});

describe('it changes nothing', () => {
  const snapshot = () => ({
    worktrees: sh(repo, 'worktree', 'list', '--porcelain'),
    refs: sh(repo, 'for-each-ref', '--format=%(refname) %(objectname)'),
    status: Object.fromEntries(readdirSync(join(root, 'wt')).map(name => [name, readdirSync(join(root, 'wt', name)).sort().join(',')])),
  });

  test('before and after: the same worktrees, refs and files; and only reads are run: git read commands, gh pr list, du, sqlite3 -readonly', () => {
    const s = scene();
    const before = snapshot();
    const calls: string[][] = [];
    const exec: Exec = (command, args, cwd) => { calls.push([command, ...args]); return run(command, args, cwd); };
    const out: string[] = [];
    const code = main([repo, '--db', join(root, 'none.db'), '--teams-dir', join(root, 'none')], { exec, write: t => out.push(t), fail: () => {}, pulls: s.pulls, owners: s.owners, lastUsed: s.lastUsed });
    expect(code).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(calls.length).toBeGreaterThan(20);
    const readOnlyGit = new Set(['rev-parse', 'worktree', 'status', 'log', 'merge-base', 'rev-list', 'for-each-ref', 'symbolic-ref']);
    for (const [command, ...args] of calls) {
      if (command === 'git') {
        expect(args.slice(0, READ_ONLY_GIT.length), args.join(' ')).toEqual(READ_ONLY_GIT);
        const rest = args.slice(READ_ONLY_GIT.length);
        const git = rest[0] === '-C' ? rest.slice(2) : rest;
        expect(readOnlyGit.has(git[0]), git.join(' ')).toBe(true);
        if (git[0] === 'worktree') expect(git.slice(0, 3)).toEqual(['worktree', 'list', '--porcelain']);
      } else expect(['du']).toContain(command);
    }
    expect(out.join('\n')).toContain('## Worktrees (9)');
  });

  test('the commands it prints are only for the safe rows and never force or delete a folder; hold and verify rows get none', () => {
    const s = scene();
    const text = format(audit({ repo, base: 'origin/main', now: NOW, pulls: s.pulls, owners: s.owners, lastUsed: s.lastUsed }));
    const commands = text.split('## Commands')[1].split('\n').filter(line => line.startsWith('git '));
    expect(commands).toContain(`git worktree remove ${shellQuote(s.paths.merged)}`);
    expect(commands).toContain(`git worktree remove ${shellQuote(s.paths.squashed)}`);
    expect(commands).toContain("git branch -d 'old-merged'");
    for (const path of [s.paths.wip, s.paths.open, s.paths.owned, s.paths.fresh, s.paths.ahead, s.paths.closed]) expect(commands.join('\n')).not.toContain(path);
    expect(commands.join('\n')).not.toMatch(/--force| -f |rm -rf/);
    expect(commands.join('\n')).not.toContain(join(root, 'wt', 'stray'));
  });
});

describe('it does not even touch the index', () => {
  const indexOf = (path: string) => readFileSync(join(sh(path, 'rev-parse', '--absolute-git-dir').trim(), 'index'));

  test('a worktree whose stat data is stale (a file touched, nothing changed) keeps the same index bytes; a plain `git status` does rewrite it', () => {
    const path = worktree('stale', 'f/stale');
    const stale = (seconds: number) => { const at = new Date(Date.now() + seconds * 1000); utimesSync(join(path, 'a.txt'), at, at); };
    stale(5);
    const plain = indexOf(path);
    sh(path, 'status', '--porcelain');
    expect(indexOf(path).equals(plain), 'the control: plain git status refreshes the index').toBe(false);
    stale(20);
    const before = indexOf(path);
    const result = audit({ repo, base: 'origin/main', now: NOW });
    expect(rowOf(result, path).dirty).toBe('clean');
    expect(indexOf(path).equals(before)).toBe(true);
    expect(main([repo, '-b', 'origin/main'], { write: () => {}, fail: () => {}, pulls: new Map(), owners: new Map(), lastUsed: () => undefined })).toBe(0);
    expect(indexOf(path).equals(before)).toBe(true);
  });

  test('every git command carries --no-optional-locks, whichever way the audit is called; the default exec sets GIT_OPTIONAL_LOCKS=0 and no lazy fetch', () => {
    worktree('one', 'f/one'); worktree('two', 'f/two');
    const calls: string[][] = [];
    audit({ repo, base: 'origin/main', exec: (command, args, cwd) => { calls.push([command, ...args]); return run(command, args, cwd); } });
    findBase(repo, undefined, (command, args) => { calls.push([command, ...args]); return 'x'; });
    const gits = calls.filter(call => call[0] === 'git');
    expect(gits.length).toBeGreaterThan(8);
    for (const call of gits) expect(call.slice(1, 4), call.join(' ')).toEqual(READ_ONLY_GIT);
    expect(readFileSync(join(__dirname, '../../../../scripts/worktree-audit.mjs'), 'utf8')).toMatch(/GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1'/);
  });
});

describe('what it will not advise', () => {
  test('a locked worktree is held, clean or not, and when its folder was moved aside it is not pruned or removed either', () => {
    const clean = worktree('lockedclean', 'f/lc'); sh(repo, 'worktree', 'lock', '--reason', 'on a usb stick', clean);
    const moved = worktree('lockedmoved', 'f/lm'); sh(repo, 'worktree', 'lock', moved); renameSync(moved, `${moved}-aside`);
    const gone = worktree('gone', 'f/gone'); rmSync(gone, { recursive: true });
    const result = audit({ repo, base: 'origin/main', now: NOW });
    expect(rowOf(result, clean)).toMatchObject({ locked: true, bucket: 'hold-locked', prunable: false });
    expect(rowOf(result, moved)).toMatchObject({ locked: true, dirty: 'missing', bucket: 'hold-locked', prunable: false });
    expect(rowOf(result, gone)).toMatchObject({ locked: false, dirty: 'missing', bucket: 'prunable', prunable: true });
    const text = format(result);
    const commands = text.split('## Commands')[1].split('\n').filter(line => line.startsWith('git '));
    expect(commands).toEqual(['git worktree prune']);
    expect(text).not.toContain(`remove '${clean}'`);
    rmSync(gone, { recursive: true, force: true });
    sh(repo, 'worktree', 'prune');
    expect(format(audit({ repo, base: 'origin/main', now: NOW })).split('## Commands')[1]).not.toContain('git worktree prune');
  });

  test('a status that fails is `unknown`, not `clean`, and gets no command, however merged the worktree looks', () => {
    const path = worktree('unread', 'f/unread'); push(path, 'f/unread');
    const exec: Exec = (command, args, cwd) => {
      if (command === 'git' && args.includes('status')) throw new Error('index is damaged');
      return run(command, args, cwd);
    };
    const result = audit({ repo, base: 'origin/main', now: NOW, exec });
    expect(rowOf(result, path)).toMatchObject({ merged: true, dirty: 'unknown', bucket: 'review' });
    expect(format(result)).not.toContain(path + "'");
    expect(audit({ repo, base: 'origin/main', now: NOW })).toBeTruthy();
    expect(rowOf(audit({ repo, base: 'origin/main', now: NOW }), path).bucket).toBe('safe');
  });

  test('a branch with no worktree whose origin ref is one commit behind is not safe, whatever its PR says; one whose tip is on origin is', () => {
    sh(repo, 'checkout', '-qb', 'f/behind'); commit(repo, 'b.txt', '1'); sh(repo, 'push', '-q', 'origin', 'f/behind'); commit(repo, 'b.txt', '2');
    sh(repo, 'checkout', '-qb', 'f/level', 'main'); commit(repo, 'c.txt', '1'); sh(repo, 'push', '-q', 'origin', 'f/level');
    sh(repo, 'checkout', '-q', 'main');
    const pulls = new Map([['f/behind', { number: 8, state: 'closed' }], ['f/level', { number: 9, state: 'closed' }]]);
    const result = audit({ repo, base: 'origin/main', now: NOW, pulls });
    const branch = (name: string) => result.branches.find(b => b.name === name)!;
    expect(branch('f/behind')).toMatchObject({ remote: 'differs-from-origin', bucket: 'review' });
    expect(branch('f/level')).toMatchObject({ remote: 'on-origin', bucket: 'safe' });
    const commands = format(result).split('## Commands')[1];
    expect(commands).not.toContain('f/behind');
    expect(commands).toContain("git branch -D 'f/level'");
  });

  test('a live worktree whose path has a newline is read exactly (not missing, not prunable), gets no prune advice, and its remove command is quoted', () => {
    const path = worktree('two\nlines', 'f/nl'); push(path, 'f/nl');
    const result = audit({ repo, base: 'origin/main', now: NOW });
    expect(rowOf(result, path)).toMatchObject({ dirty: 'clean', prunable: false, bucket: 'safe' });
    const text = format(result);
    expect(text).not.toContain('git worktree prune');
    expect(text).toContain(`git worktree remove ${shellQuote(path)}`);
    expect(text.split('## Worktrees')[1].split('\n\n')[0].split('\n')).toHaveLength(3);
  });

  test('a missing folder git does not call prunable is for a person to look at, not for a repository-wide prune; plain porcelain with a quoted path is not trusted', () => {
    expect(bucketOf({ dirty: 'missing', merged: true, remote: 'pushed', recent: false, prunable: false })).toBe('review');
    const list = parseWorktrees('worktree /m\nHEAD a\nbranch refs/heads/main\n\nworktree "/w/two\\nlines"\nHEAD b\ndetached\n');
    expect(list[1]).toMatchObject({ quoted: true, detached: true });
    const nul = parseWorktrees('worktree /m\0HEAD a\0branch refs/heads/main\0\0worktree /w/two\nlines\0HEAD b\0detached\0locked why\0\0');
    expect(nul.map(w => [w.path, w.quoted, w.locked])).toEqual([['/m', false, false], ['/w/two\nlines', false, true]]);
  });

  test('a branch is named by its full ref minus refs/heads/, so a tag of the same name does not change the branch or its command', () => {
    sh(repo, 'branch', 'collision', 'main'); sh(repo, 'tag', 'collision', 'main'); sh(repo, 'branch', 'heads/odd', 'main');
    const checked = worktree('checked', 'dup'); sh(repo, 'tag', 'dup', 'main');
    const result = audit({ repo, base: 'origin/main', now: NOW });
    expect(result.branches.map(b => b.name).sort()).toEqual(['collision', 'heads/odd']);
    expect(rowOf(result, checked).branch).toBe('dup');
    const commands = format(result).split('## Commands')[1];
    expect(commands).toContain("git branch -d 'collision'");
    expect(commands).toContain("git branch -d 'heads/odd'");
    expect(commands).not.toContain('refs/heads');
  });

  test('a path or a branch with a dollar, backticks, a quote or a newline is printed as text a shell reads back unchanged', () => {
    const names = ["a$(touch${IFS}/tmp/PWNED)", 'b`id`', "c'd\"e", 'f g\nh', '$HOME'];
    for (const name of names) {
      const out = execFileSync('sh', ['-c', `printf '%s' ${shellQuote(name)}`], { encoding: 'utf8' });
      expect(out).toBe(name);
    }
    const path = worktree('odd $(x) `y` it\'s', 'f/odd'); push(path, 'f/odd');
    sh(repo, 'branch', 'p$(touch${IFS}/tmp/PWNED)', 'main');
    const text = format(audit({ repo, base: 'origin/main', now: NOW }));
    const commands = text.split('## Commands')[1].split('\n').filter(line => line.startsWith('git '));
    expect(commands).toContain(`git worktree remove ${shellQuote(path)}`);
    expect(commands).toContain("git branch -d 'p$(touch${IFS}/tmp/PWNED)'");
    expect(commands.join('\n')).not.toMatch(/"/);
  });
});

describe('the command line', () => {
  test('--json prints the result; an unknown option is 2; a base that is not there is 1; a folder that is not a repo is 1', () => {
    const s = scene();
    const out: string[] = []; const err: string[] = [];
    const deps = { write: (t: string) => out.push(t), fail: (t: string) => err.push(t), pulls: s.pulls, owners: s.owners, lastUsed: s.lastUsed };
    expect(main([repo, '--json', '-b', 'origin/main'], deps)).toBe(0);
    expect(JSON.parse(out[0]).rows).toHaveLength(9);
    expect(err).toEqual([]);
    expect(main(['--nope'], deps)).toBe(2);
    expect(main([repo, '-b', 'origin/missing'], deps)).toBe(1);
    expect(err.join('\n')).toContain('base ref not found: origin/missing');
    expect(main([root], deps)).toBe(1);
    expect(err.join('\n')).toContain('not a git repo');
    expect(main([repo], deps)).toBe(0);
    expect(err.join('\n')).toContain('warn: no -b given; MERGED checks against origin/main');
  });

  test('the base is origin/HEAD, then origin/main', () => {
    expect(findBase(repo, undefined)).toBe('origin/main');
    expect(findBase(repo, 'origin/zzz')).toBeUndefined();
  });
});

describe('where the owner, the last use and the PR state come from', () => {
  test('team.json members with a worktree; a team with endedAt is ended; a folder with no team.json is skipped', () => {
    const teams = join(root, 'teams');
    mkdirSync(join(teams, 'a'), { recursive: true }); mkdirSync(join(teams, 'b')); mkdirSync(join(teams, 'c'));
    writeFileSync(join(teams, 'a', 'team.json'), JSON.stringify({ name: 'Alpha', members: [{ label: 'coder-1', worktree: { path: '/wt/1' } }, { label: 'watcher' }] }));
    writeFileSync(join(teams, 'b', 'team.json'), JSON.stringify({ name: 'Beta', endedAt: '2026-12-01T00:00:00Z', members: [{ label: 'x', worktree: { path: '/wt/2' } }] }));
    writeFileSync(join(teams, 'c', 'team.json'), '{not json');
    const owners = loadOwners(teams);
    expect(owners.get('/wt/1')).toEqual({ team: 'Alpha', label: 'coder-1', ended: false });
    expect(owners.get('/wt/2')).toEqual({ team: 'Beta', label: 'x', ended: true });
    expect(owners.size).toBe(2);
    expect((loadOwners(join(root, 'absent'))).size).toBe(0);
  });

  test('the newest opencode session in the worktree or below it, read with sqlite3 -readonly; no database, no answer', () => {
    const db = join(root, 'opencode.db'); writeFileSync(db, '');
    const calls: string[][] = [];
    const exec: Exec = (command, args) => { calls.push([command, ...args]); return '/wt/1\t1000\n/wt/1/sub\t5000\n/wt/12\t9000\n'; };
    const used = loadSessions(db, exec);
    expect(used('/wt/1')).toBe(5000);
    expect(used('/wt/2')).toBeUndefined();
    expect(calls[0].slice(0, 2)).toEqual(['sqlite3', '-readonly']);
    expect((loadSessions(join(root, 'absent.db'), exec))('/wt/1')).toBeUndefined();
  });

  test('gh pr list: the newest PR of a branch wins, a draft is a draft, and a failing gh gives no PR state', () => {
    const exec: Exec = () => JSON.stringify([{ number: 1, state: 'CLOSED', isDraft: false, headRefName: 'b' }, { number: 2, state: 'OPEN', isDraft: true, headRefName: 'b' }, { number: 3, state: 'MERGED', isDraft: false, headRefName: 'c' }]);
    const pulls = loadPulls('/r', exec);
    expect(pulls.get('b')).toEqual({ number: 2, state: 'draft' });
    expect(pulls.get('c')).toEqual({ number: 3, state: 'merged' });
    expect((loadPulls('/r', () => { throw new Error('no gh'); })).size).toBe(0);
  });
});

describe('the pieces', () => {
  test('parseWorktrees reads detached, branch, locked (with or without a reason) and prunable entries', () => {
    const list = parseWorktrees('worktree /m\nHEAD aaa\nbranch refs/heads/main\n\nworktree /d\nHEAD bbb\ndetached\n\nworktree /p\nHEAD ccc\nbranch refs/heads/x\nprunable gitdir file points to non-existent location\n\nworktree /l\nHEAD ddd\ndetached\nlocked\n\nworktree /r\nHEAD eee\ndetached\nlocked on a stick\n');
    expect(list.map(w => [w.path, w.branch, w.detached, w.prunable, w.locked])).toEqual([['/m', 'main', false, false, false], ['/d', null, true, false, false], ['/p', 'x', false, true, false], ['/l', null, true, false, true], ['/r', null, true, false, true]]);
  });

  test('bucketOf: tracked edits and an open PR hold before anything else; unpushed work is never safe unless it is merged into the base', () => {
    const base = { dirty: 'clean', merged: false, remote: 'pushed', recent: false } as const;
    expect(bucketOf({ ...base, dirty: 'wip:2', merged: true })).toBe('hold-wip');
    expect(bucketOf({ ...base, merged: true, pr: { number: 1, state: 'open' } })).toBe('hold-open-pr');
    expect(bucketOf({ ...base, merged: true, owner: { team: 't', label: 'l', ended: false } })).toBe('hold-owned');
    expect(bucketOf({ ...base, merged: true, recent: true })).toBe('verify-recent-session');
    expect(bucketOf({ ...base, merged: true })).toBe('safe');
    expect(bucketOf({ ...base, pr: { number: 1, state: 'merged' } })).toBe('safe');
    expect(bucketOf({ ...base, remote: 'ahead2', pr: { number: 1, state: 'closed' } })).toBe('review');
    expect(bucketOf({ ...base, dirty: 'scratch:3' })).toBe('review');
    expect(bucketOf({ ...base, merged: true, locked: true })).toBe('hold-locked');
    expect(bucketOf({ ...base, merged: true, dirty: 'unknown' })).toBe('review');
    expect(bucketOf({ ...base, merged: true, dirty: 'missing' })).toBe('prunable');
    expect(bucketOf({ ...base, merged: true, dirty: 'missing', locked: true })).toBe('hold-locked');
  });
});
