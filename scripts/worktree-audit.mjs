#!/usr/bin/env node
// Worktree audit: what each git worktree of a repository holds, which team member owns it, and what could go. Read-only: it runs
// `git`, `du` and `gh pr list`, reads the teams' team.json files, and prints the commands a person could run. It never deletes.
//
//   node scripts/worktree-audit.mjs [-b <base-ref>] [--teams <folder>] [--no-gh] [--json] [repo-path]
//
//   -b <base-ref>     what "merged" means (default: origin/HEAD, else main, else master). Pass origin/<branch> when PRs target another branch.
//   --teams <folder>  where the teams' folders are (default ~/.agent-teams/teams): the owner of a worktree is the member whose team.json names it.
//   --no-gh           skip the pull-request lookup (no network).
//
// A rewrite, in our own words and for our teams, of the idea behind worktree-audit.sh and worktree-cleanup.md in poteto's pstack
// (https://github.com/cursor/plugins/tree/main/pstack, MIT, pinned at aa9d1df, see docs/upstream/pstack/PIN). No code is taken from it. Where it
// reads a Cursor chat transcript to see what is in use, this reads team.json. The bucket is advice, not permission.
// Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DAY = 86_400_000;

/** Runs a command and returns its stdout, or `undefined` when it fails (a missing ref, no `gh`, no network). */
export function runCommand(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

/** `git worktree list --porcelain` into rows. A directory git lists but that is gone is `prunable`. */
export function parseWorktrees(porcelain) {
  return porcelain.split(/\n\s*\n/).map(block => block.trim()).filter(Boolean).map(block => {
    const row = { path: '', head: '', branch: undefined, detached: false, bare: false, prunable: false };
    for (const line of block.split('\n')) {
      const [key, ...rest] = line.split(' ');
      const value = rest.join(' ');
      if (key === 'worktree') row.path = value;
      else if (key === 'HEAD') row.head = value;
      else if (key === 'branch') row.branch = value.replace(/^refs\/heads\//, '');
      else if (key === 'detached') row.detached = true;
      else if (key === 'bare') row.bare = true;
      else if (key === 'prunable') row.prunable = true;
    }
    return row;
  });
}

const realOf = path => { try { return realpathSync(path); } catch { return resolve(path); } };

/** The worktrees the teams' team.json files name, by real path: who owns each, and whether that member is still on the roster. */
export function owners(teamsDir) {
  const found = new Map();
  let folders = [];
  try { folders = readdirSync(teamsDir); } catch { return found; }
  for (const folder of folders) {
    let team;
    try { team = JSON.parse(readFileSync(join(teamsDir, folder, 'team.json'), 'utf8')); } catch { continue; }
    const name = team.name ?? folder;
    for (const member of team.members ?? []) {
      if (member.worktree?.path) found.set(realOf(member.worktree.path), { team: name, label: member.label, state: 'on the roster' });
    }
    for (const member of team.charter?.members ?? []) {
      const path = member.checkout?.path;
      if (path && !found.has(realOf(path))) found.set(realOf(path), { team: name, label: member.label, state: member.state ?? 'planned' });
    }
  }
  return found;
}

export const bucketOf = row => {
  if (row.main) return 'main';
  if (row.prunable) return 'prune';
  if (row.owner?.state === 'on the roster') return 'in-use';
  if (row.wip > 0) return 'hold-wip';
  if (row.unpushed > 0 && !row.merged) return 'hold-unpushed';
  if (row.idleDays !== undefined && row.idleDays < 1) return 'recent';
  if (row.merged || row.pr?.state === 'MERGED') return row.scratch > 0 ? 'safe-after-scratch' : 'safe';
  if (row.pr?.state === 'CLOSED') return 'check-closed-pr';
  return 'keep-unmerged';
};

/** The command that would act on a row. Printed, never run. */
export function suggestion(row, repo) {
  if (row.bucket === 'prune') return `git -C ${repo} worktree prune`;
  if (row.bucket === 'safe') return `git -C ${repo} worktree remove ${row.path}`;
  if (row.bucket === 'safe-after-scratch') return `git -C ${repo} worktree remove --force ${row.path}   # drops ${row.scratch} untracked file(s): look at them first`;
  if (row.bucket === 'orphan') return `rm -rf ${row.path}   # not a git worktree: check nothing needs it first`;
  return undefined;
}

const count = text => (text ?? '').split('\n').filter(Boolean).length;

/** Everything about one registered worktree. `run(cmd, args, cwd)` is the command runner (the tests pass a fake `gh`). */
function inspect(row, ctx) {
  const { repo, base, run, now, ghOn, owned } = ctx;
  const out = { path: row.path, branch: row.branch ?? (row.detached ? '(detached)' : '(none)'), main: row.path === ctx.mainPath, prunable: row.prunable || !existsSync(row.path) };
  out.owner = owned.get(realOf(row.path));
  if (out.prunable) return { ...out, sizeKb: 0, merged: false, wip: 0, scratch: 0, unpushed: 0 };
  const du = run('du', ['-sk', row.path], repo);
  out.sizeKb = du ? Number(du.split(/\s+/)[0]) || 0 : 0;
  const committed = Number(run('git', ['log', '-1', '--format=%ct', 'HEAD'], row.path)?.trim());
  const gitDir = run('git', ['rev-parse', '--absolute-git-dir'], row.path)?.trim();
  let touched = Number.isFinite(committed) ? committed * 1000 : undefined;
  try { if (gitDir) touched = Math.max(touched ?? 0, statSync(join(gitDir, 'index')).mtimeMs); } catch { /* a fresh worktree has no index yet */ }
  out.idleDays = touched === undefined ? undefined : Math.max(0, Math.floor((now - touched) / DAY));
  out.merged = base ? run('git', ['merge-base', '--is-ancestor', 'HEAD', base], row.path) !== undefined : false;
  const status = run('git', ['status', '--porcelain'], row.path) ?? '';
  const lines = status.split('\n').filter(Boolean);
  out.scratch = lines.filter(line => line.startsWith('??')).length;
  out.wip = lines.length - out.scratch;
  out.unpushed = Number(run('git', ['rev-list', '--count', 'HEAD', '--not', '--remotes'], row.path)?.trim()) || 0;
  if (ghOn && row.branch && !out.main) {
    const listed = run('gh', ['pr', 'list', '--head', row.branch, '--state', 'all', '--json', 'number,state,url', '--limit', '1'], row.path);
    try { out.pr = listed ? JSON.parse(listed)[0] : undefined; } catch { out.pr = undefined; }
  }
  return out;
}

/** Checkouts next to the worktrees that git does not list: copies that outlived their worktree (the leak the first audit found: 1.17 GB). */
function orphans(rows, mainPath, run) {
  const commonDir = realOf(resolve(mainPath, run('git', ['rev-parse', '--git-common-dir'], mainPath)?.trim() || '.git'));
  const origin = run('git', ['config', '--get', 'remote.origin.url'], mainPath)?.trim();
  const ofThisRepo = path => {
    try {
      const dot = join(path, '.git');
      if (statSync(dot).isFile()) return realOf(dirname(dirname(readFileSync(dot, 'utf8').replace(/^gitdir:\s*/, '').trim()))) === commonDir;
      return origin !== undefined && run('git', ['config', '--get', 'remote.origin.url'], path)?.trim() === origin;
    } catch { return false; }
  };
  const registered = new Set(rows.map(row => realOf(row.path)));
  const parents = new Set(rows.filter(row => row.path !== mainPath).map(row => dirname(row.path)));
  const found = [];
  for (const parent of parents) {
    let names = [];
    try { names = readdirSync(parent); } catch { continue; }
    for (const name of names) {
      const path = join(parent, name);
      let info;
      try { info = statSync(path); } catch { continue; }
      // Only a checkout of this repository (a worktree whose registration is gone, or a clone of the same origin): a shared folder such as /tmp holds a lot that is nobody's.
      if (!info.isDirectory() || registered.has(realOf(path)) || !existsSync(join(path, '.git')) || !ofThisRepo(path)) continue;
      const du = run('du', ['-sk', path], parent);
      found.push({ path, branch: '', main: false, sizeKb: du ? Number(du.split(/\s+/)[0]) || 0 : 0, merged: false, wip: 0, scratch: 0, unpushed: 0, bucket: 'orphan', idleDays: undefined, owner: undefined });
    }
  }
  return found;
}

/** The audit: one row per worktree git lists, one per orphan folder, each with a bucket, and the repository's merged branches. */
export function audit({ repo, base, teamsDir = join(homedir(), '.agent-teams', 'teams'), gh = true, run = runCommand, now = Date.now() }) {
  const listed = run('git', ['worktree', 'list', '--porcelain'], repo);
  if (listed === undefined) throw new Error(`${repo} is not a git repository, or git could not list its worktrees.`);
  const worktrees = parseWorktrees(listed);
  const mainPath = worktrees[0]?.path ?? repo;
  const baseRef = base ?? ['refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master'].map(ref => (run('git', ['rev-parse', '--verify', '--quiet', ref], repo) !== undefined ? ref.replace(/^refs\/(remotes|heads)\//, '') : undefined)).find(Boolean);
  const ctx = { repo: mainPath, mainPath, base: baseRef, run, now, ghOn: gh, owned: owners(teamsDir) };
  const rows = worktrees.filter(row => !row.bare).map(row => inspect(row, ctx));
  for (const row of rows) row.bucket = bucketOf(row);
  const strays = orphans(worktrees, mainPath, run);
  const merged = baseRef ? count(run('git', ['branch', '--merged', baseRef, '--format=%(refname:short)'], repo)) : 0;
  const branches = count(run('git', ['branch', '--format=%(refname:short)'], repo));
  return { repo: mainPath, base: baseRef, rows: [...rows, ...strays], branches, mergedBranches: merged };
}

const size = kb => (kb >= 1_048_576 ? `${(kb / 1_048_576).toFixed(1)} GB` : kb >= 1024 ? `${Math.round(kb / 1024)} MB` : `${kb} KB`);

/** The report as text: a table, the totals by bucket, the commands to look at. */
export function format(result) {
  const lines = [`Repository ${result.repo} · merged means in ${result.base ?? '(no base found: pass -b)'} · ${result.rows.length} entries`, ''];
  const cells = result.rows.map(row => [
    row.bucket + (row.wip ? ` wip:${row.wip}` : '') + (row.scratch ? ` scratch:${row.scratch}` : '') + (row.unpushed ? ` unpushed:${row.unpushed}` : ''),
    size(row.sizeKb), row.idleDays === undefined ? '-' : `${row.idleDays}d`, row.merged ? 'merged' : '-', row.pr ? `PR #${row.pr.number} ${row.pr.state}` : '-',
    row.owner ? `${row.owner.team}/${row.owner.label} (${row.owner.state})` : '-', row.path.replace(homedir(), '~') + (row.branch ? `  [${row.branch}]` : ''),
  ]);
  const head = ['bucket', 'size', 'idle', 'merged', 'pull request', 'owner', 'path'];
  const widths = head.map((title, i) => Math.max(title.length, ...cells.map(row => row[i].length)));
  const render = row => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ');
  lines.push(render(head), ...cells.map(render), '');
  const totals = {};
  for (const row of result.rows) totals[row.bucket] = (totals[row.bucket] ?? 0) + row.sizeKb;
  lines.push('By bucket: ' + Object.entries(totals).map(([bucket, kb]) => `${bucket} ${size(kb)}`).join(', '));
  lines.push(`Branches: ${result.branches} local, ${result.mergedBranches} already merged into ${result.base ?? 'the base'} (delete them with git branch -d once you have checked)`, '');
  const commands = result.rows.map(row => suggestion(row, result.repo)).filter(Boolean);
  lines.push(commands.length ? 'Commands for a person to run once they agree (nothing here has been run):' : 'Nothing to suggest.', ...commands.map(command => `  ${command}`));
  lines.push('', 'The bucket is advice, not permission: a worktree a member or the user still uses is theirs to keep, whatever its bucket says.');
  return lines.join('\n') + '\n';
}

export function parseArgs(argv) {
  const options = { gh: true, json: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-b') options.base = argv[++i];
    else if (arg === '--teams') options.teamsDir = argv[++i];
    else if (arg === '--no-gh') options.gh = false;
    else if (arg === '--json') options.json = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else rest.push(arg);
  }
  options.repo = resolve(rest[0] ?? process.cwd());
  return options;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realOf(process.argv[1])) {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('usage: node scripts/worktree-audit.mjs [-b <base-ref>] [--teams <folder>] [--no-gh] [--json] [repo-path]');
  } else {
    try {
      const result = audit(options);
      process.stdout.write(options.json ? JSON.stringify(result, null, 2) + '\n' : format(result));
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }
}
