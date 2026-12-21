#!/usr/bin/env node
// Read-only audit of a repository's git worktrees, branches and stray checkouts. It never deletes, removes, prunes, fetches or writes anything
// (git runs with `--no-optional-locks`, so even the index is left alone, and without lazy fetching): it prints a table, a bucket for each
// worktree, and the commands a person could run, shell-quoted. Deleting stays a human step, and nothing locked, unreadable or unpushed gets a command.
//
//   node scripts/worktree-audit.mjs [-b|--base <ref>] [--json] [--teams-dir <dir>] [--db <opencode.db>] [repo-path]
//
//   repo-path   defaults to the current repository.
//   -b          the ref MERGED is checked against (default: origin/HEAD, then origin/main, then origin/master). Not fetched: run `git fetch` first
//               if it may be stale. A squash-merged branch is not an ancestor of the base, so the PR state is the real signal there.
//   --teams-dir where the teams are (default ~/.agent-teams/teams): a worktree named in a team's `team.json` is owned by that member.
//   --db        opencode's database (default ~/.local/share/opencode/opencode.db): the newest session that ran in a worktree says when it was last used.
//
// Rewritten from pstack's `worktree-audit.sh` (cursor/plugins, MIT, Lauren Tan, pinned at aa9d1df; see docs/upstream/pstack/UPSTREAM.md): the same
// columns and buckets, with the owner and the last use read from our team records and opencode's session store instead of Cursor's chat transcripts,
// and two more findings: local branches no worktree has, and checkouts next to the worktrees that git does not know. Team rules win over this
// file: it only reads, and the commands it prints are for a person to run.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DAY = 86_400_000;
export const RECENT_DAYS = 4;

/** Runs a command and returns its stdout; throws when it fails. */
export const run = (command, args, cwd) => execFileSync(command, args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
});

/** Every git command goes out as `git --no-optional-locks -c core.fsmonitor=false ...`: a plain `git status` rewrites a stale index and takes `index.lock`. */
export const READ_ONLY_GIT = ['--no-optional-locks', '-c', 'core.fsmonitor=false'];
export const readOnly = exec => {
  if (exec.readOnly) return exec;
  const wrapped = (command, args, cwd) => exec(command, command === 'git' ? [...READ_ONLY_GIT, ...args] : args, cwd);
  wrapped.readOnly = true;
  return wrapped;
};

/** A word for a shell: single quotes, so that `$(...)`, backticks and `"` in a path or a branch name are text. */
export const shellQuote = text => `'${String(text).replace(/'/g, `'\\''`)}'`;

const tryRun = (exec, command, args, cwd) => { try { return exec(command, args, cwd); } catch { return undefined; } };

/**
 * `git worktree list --porcelain -z`, one entry per worktree; the first is the main checkout. With `-z` every field ends in NUL and an entry in a second
 * NUL, so a path is exact (a newline or a quote in it is not escaped by git). Plain porcelain text is read too, but git quotes an unusual path there:
 * such an entry is marked `quoted` and its path is not trusted.
 */
export function parseWorktrees(porcelain) {
  const nul = porcelain.includes('\0');
  const records = nul
    ? porcelain.split('\0\0').map(block => block.split('\0').filter(Boolean))
    : porcelain.split(/\n\n+/).map(block => block.split('\n').filter(Boolean));
  const out = [];
  for (const lines of records) {
    if (!lines.length || !lines[0].startsWith('worktree ')) continue;
    const entry = { path: lines[0].slice('worktree '.length), head: '', branch: null, detached: false, prunable: false, locked: false, bare: false, quoted: !nul && lines[0].startsWith('worktree "') };
    for (const line of lines.slice(1)) {
      if (line.startsWith('HEAD ')) entry.head = line.slice(5);
      else if (line.startsWith('branch ')) entry.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'detached') entry.detached = true;
      else if (line === 'bare') entry.bare = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) entry.prunable = true;
      else if (line === 'locked' || line.startsWith('locked ')) entry.locked = true;
    }
    out.push(entry);
  }
  return out;
}

/** The worktrees of the team records: path -> { team, label, ended }. A member's worktree is the one `members[].worktree.path` names. */
export function loadOwners(teamsDir, read = readFileSync, list = readdirSync) {
  const owners = new Map();
  let ids = [];
  try { ids = list(teamsDir); } catch { return owners; }
  for (const id of ids) {
    let team;
    try { team = JSON.parse(read(join(teamsDir, id, 'team.json'), 'utf8')); } catch { continue; }
    for (const member of team.members ?? []) {
      const path = member?.worktree?.path;
      if (typeof path === 'string') owners.set(path, { team: team.name ?? id, label: member.label, ended: Boolean(team.endedAt) });
    }
  }
  return owners;
}

/** The newest `time_updated` (ms) of an opencode session whose directory is the worktree or below it, from opencode's own store, read-only. */
export function loadSessions(db, exec = run) {
  const found = new Map();
  if (!existsSync(db)) return () => undefined;
  const text = tryRun(exec, 'sqlite3', ['-readonly', '-separator', '\t', db, 'select directory, max(time_updated) from session_v2 group by directory'], undefined);
  for (const line of (text ?? '').split('\n')) {
    const [directory, at] = line.split('\t');
    if (directory && Number(at)) found.set(directory, Number(at));
  }
  return worktree => {
    let newest;
    for (const [directory, at] of found) if ((directory === worktree || directory.startsWith(`${worktree}/`)) && (newest === undefined || at > newest)) newest = at;
    return newest;
  };
}

/** PR state by branch, from `gh`: `{ branch: 'open' | 'draft' | 'merged' | 'closed' }` with `#number/state` (the newest PR of a branch wins). Empty when gh cannot read them. */
export function loadPulls(repo, exec = run) {
  const text = tryRun(exec, 'gh', ['pr', 'list', '--state', 'all', '--limit', '1000', '--json', 'number,state,isDraft,headRefName'], repo);
  const pulls = new Map();
  if (!text) return pulls;
  let list = [];
  try { list = JSON.parse(text); } catch { return pulls; }
  for (const pr of list.sort((a, b) => a.number - b.number)) {
    pulls.set(pr.headRefName, { number: pr.number, state: pr.state === 'OPEN' && pr.isDraft ? 'draft' : String(pr.state).toLowerCase() });
  }
  return pulls;
}

/** What to do with a worktree, as advice: `hold-*` keep it (a locked one too), `verify-*` ask first, `safe` can be removed, `prunable` is a folder that is gone, `review` is for a person to look at (a state that could not be read is one). */
export function bucketOf({ dirty, pr, merged, remote, owner, recent, locked = false, prunable = true }) {
  if (locked) return 'hold-locked';
  if (dirty === 'missing') return prunable ? 'prunable' : 'review';
  if (dirty === 'unknown') return 'review';
  if (dirty.startsWith('wip:')) return 'hold-wip';
  if (pr && (pr.state === 'open' || pr.state === 'draft')) return 'hold-open-pr';
  if (owner && !owner.ended) return 'hold-owned';
  if (recent) return 'verify-recent-session';
  if (merged) return 'safe';
  if (pr && (pr.state === 'merged' || pr.state === 'closed')) return remote === 'pushed' ? 'safe' : 'review';
  return 'review';
}

const kb = text => { const n = Number.parseInt(String(text ?? '').split(/\s/)[0], 10); return Number.isFinite(n) ? n : 0; };
export const human = sizeKb => sizeKb >= 1024 * 1024 ? `${(sizeKb / 1024 / 1024).toFixed(1)}G` : sizeKb >= 1024 ? `${Math.round(sizeKb / 1024)}M` : `${sizeKb}K`;

export function findBase(repo, given, execute = run) {
  const exec = readOnly(execute);
  const has = ref => tryRun(exec, 'git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo) !== undefined;
  if (given) return has(given) ? given : undefined;
  const head = tryRun(exec, 'git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repo)?.trim();
  return [head, 'origin/main', 'origin/master'].find(ref => ref && has(ref));
}

/**
 * The audit: one row per worktree (not the main checkout), the local branches no worktree has, and the folders next to the worktrees that
 * hold a checkout git does not list. Every command goes through `deps.run`, and only git, gh, sqlite3 (read-only) and du are run.
 */
export function audit({ repo, base, now = Date.now(), exec: execute = run, pulls = new Map(), owners = new Map(), lastUsed = () => undefined, exists = existsSync, list = readdirSync }) {
  const exec = readOnly(execute);
  const git = (...args) => exec('git', args, repo);
  const listed = tryRun(exec, 'git', ['worktree', 'list', '--porcelain', '-z'], repo);
  // An old git without `-z`: the plain text is read, and a path it quotes is not trusted.
  const worktrees = parseWorktrees(listed ?? git('worktree', 'list', '--porcelain'));
  const main = worktrees[0]?.path;
  const isAncestor = head => tryRun(exec, 'git', ['merge-base', '--is-ancestor', head, base], repo) !== undefined;

  const rows = worktrees.slice(1).map(wt => {
    const at = path => tryRun(exec, 'git', ['-C', wt.path, ...path]);
    const missing = wt.quoted ? false : !exists(wt.path);
    const size = missing ? 0 : kb(tryRun(exec, 'du', ['-sk', wt.path]));
    const head = wt.head || at(['rev-parse', 'HEAD'])?.trim() || '';
    const stamp = Number(at(['log', '-1', '--format=%ct', 'HEAD'])?.trim()) * 1000;
    const ageDays = Number.isFinite(stamp) && stamp > 0 ? Math.max(0, Math.floor((now - stamp) / DAY)) : undefined;
    const merged = head ? isAncestor(head) : false;
    const status = missing || wt.quoted ? undefined : at(['status', '--porcelain']);
    const porcelain = (status ?? '').split('\n').filter(Boolean);
    const tracked = porcelain.filter(line => !line.startsWith('??')).length;
    // A status that failed is `unknown`, never `clean`: uncertainty must not become advice to delete.
    const dirty = missing ? 'missing' : status === undefined ? 'unknown' : !porcelain.length ? 'clean' : tracked ? `wip:${tracked}` : `scratch:${porcelain.length}`;
    const branch = wt.branch;
    let remote = 'detached';
    if (branch) {
      const remoteHead = tryRun(exec, 'git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], repo)?.trim();
      remote = !remoteHead ? 'no-remote' : remoteHead === head ? 'pushed' : `ahead${(at(['rev-list', '--count', `refs/remotes/origin/${branch}..HEAD`]) ?? '?').trim()}`;
    }
    const pr = branch ? pulls.get(branch) : undefined;
    const owner = owners.get(wt.path);
    const used = lastUsed(wt.path);
    const recent = used !== undefined && now - used <= RECENT_DAYS * DAY;
    return {
      path: wt.path, branch, sizeKb: size, ageDays, merged, dirty, remote, locked: wt.locked, prunable: !wt.locked && wt.prunable,
      pr: pr ? `#${pr.number}/${pr.state}` : '-', owner: owner ? `${owner.team}/${owner.label}${owner.ended ? ' (team ended)' : ''}` : '-',
      lastUsed: used ? new Date(used).toISOString().slice(0, 10) : '-', bucket: bucketOf({ dirty, pr, merged, remote, owner, recent, locked: wt.locked, prunable: wt.prunable }),
    };
  }).sort((a, b) => b.sizeKb - a.sizeKb);

  const checkedOut = new Set(worktrees.map(wt => wt.branch).filter(Boolean));
  const branches = (tryRun(exec, 'git', ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], repo) ?? '').split('\n').filter(Boolean)
    .map(line => line.split(' ')).map(([ref, sha]) => [ref.replace(/^refs\/heads\//, ''), sha]).filter(([name]) => !checkedOut.has(name))
    .map(([name, sha]) => {
      const pr = pulls.get(name);
      const merged = isAncestor(sha);
      // An origin ref is proof of a push only when it is the local tip itself: a ref one commit behind leaves that commit nowhere else.
      const remoteSha = tryRun(exec, 'git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`], repo)?.trim();
      const onRemote = remoteSha !== undefined && remoteSha === sha;
      const remote = !remoteSha ? 'local-only' : onRemote ? 'on-origin' : 'differs-from-origin';
      const state = merged ? 'merged' : pr ? pr.state : 'unmerged';
      const bucket = merged || (pr && (pr.state === 'merged' || pr.state === 'closed') && onRemote) ? 'safe' : pr && (pr.state === 'open' || pr.state === 'draft') ? 'hold-open-pr' : 'review';
      return { name, state, pr: pr ? `#${pr.number}/${pr.state}` : '-', remote, bucket };
    });

  const known = new Set(worktrees.map(wt => resolve(wt.path)));
  const orphans = [];
  for (const parent of new Set(worktrees.slice(1).map(wt => dirname(resolve(wt.path))))) {
    let names = [];
    try { names = list(parent); } catch { continue; }
    for (const name of names.sort()) {
      const path = join(parent, name);
      if (known.has(path) || !exists(join(path, '.git'))) continue;
      orphans.push({ path, sizeKb: kb(tryRun(exec, 'du', ['-sk', path])) });
    }
  }
  return { base, main, rows, branches, orphans };
}

/** A path as one line of a table: control characters (a newline in a folder name) written out; the commands and `--json` keep the exact text. */
const show = text => String(text).replace(/[\u0000-\u001f\u007f]/g, c => (c === '\n' ? '\\n' : `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`));
const pad = (text, width) => String(text).padEnd(width);
const table = (head, body) => {
  const widths = head.map((title, i) => Math.max(title.length, ...body.map(row => String(row[i]).length)));
  return [head, ...body].map(row => row.map((cell, i) => (i === row.length - 1 ? String(cell) : pad(cell, widths[i]))).join('  ')).join('\n');
};

/** The report as text: the tables, the totals, and the commands for a person to run (none of them is run here). */
export function format(result) {
  const { base, rows, branches, orphans } = result;
  const out = [`# base: ${base} (read-only: nothing below was run; deleting is for a person)`, ''];
  out.push(`## Worktrees (${rows.length})`);
  out.push(rows.length ? table(['SIZE', 'AGE', 'MERGED', 'DIRTY', 'REMOTE', 'PR', 'OWNER', 'LAST_SESSION', 'BUCKET', 'WORKTREE'],
    rows.map(r => [human(r.sizeKb), r.ageDays === undefined ? '?' : `${r.ageDays}d`, r.merged ? 'YES' : 'no', r.dirty, r.remote, r.pr, r.owner, r.lastUsed, r.bucket, show(r.path)])) : '(none)');
  const totals = {};
  for (const r of rows) totals[r.bucket] = (totals[r.bucket] ?? 0) + r.sizeKb;
  out.push('', `Size by bucket: ${Object.entries(totals).map(([bucket, size]) => `${bucket} ${human(size)}`).join(', ') || '-'}`);

  out.push('', `## Local branches no worktree has (${branches.length})`);
  out.push(branches.length ? table(['STATE', 'PR', 'REMOTE', 'BUCKET', 'BRANCH'], branches.map(b => [b.state, b.pr, b.remote, b.bucket, show(b.name)])) : '(none)');

  out.push('', `## Checkouts git does not list (${orphans.length})`);
  out.push(orphans.length ? table(['SIZE', 'PATH'], orphans.map(o => [human(o.sizeKb), show(o.path)])) : '(none)');

  const commands = [
    ...rows.filter(r => r.bucket === 'safe').map(r => `git worktree remove ${shellQuote(r.path)}`),
    ...(rows.some(r => r.prunable) ? ['git worktree prune'] : []),
    ...branches.filter(b => b.bucket === 'safe').map(b => `git branch ${b.state === 'merged' ? '-d' : '-D'} ${shellQuote(b.name)}`),
  ];
  out.push('', '## Commands a person could run (none was run; `hold-*`, `verify-*` and `review` rows are left out)');
  out.push(commands.length ? commands.join('\n') : '(nothing is marked safe)');
  out.push('', 'The bucket is advice, not permission: `hold-wip` has tracked edits that are lost with the folder, `hold-owned` is a live member\'s worktree, `hold-locked` is locked by git (unlock is for a person), `verify-recent-session`',
    `had an opencode session in the last ${RECENT_DAYS} days, 'review' is unpushed, unread or unclear. A folder git does not list is for a person to look at, not to delete blind. A branch is 'safe' only when merged into the base or when its tip is the one on origin (not fetched here).`);
  return out.join('\n');
}

export function main(argv, deps = {}) {
  const exec = readOnly(deps.exec ?? run);
  const write = deps.write ?? (text => process.stdout.write(`${text}\n`));
  const fail = deps.fail ?? (text => process.stderr.write(`${text}\n`));
  const env = deps.env ?? process.env;
  let base; let json = false; let teamsDir; let db; let repo;
  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    if (arg === '-b' || arg === '--base') { base = args.shift(); if (!base) { fail(`error: ${arg} needs a ref`); return 2; } }
    else if (arg === '--json') json = true;
    else if (arg === '--teams-dir') teamsDir = args.shift();
    else if (arg === '--db') db = args.shift();
    else if (arg === '-h' || arg === '--help') {
      write(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
      return 0;
    } else if (arg.startsWith('-')) { fail(`error: unknown option: ${arg}`); return 2; }
    else repo = arg;
  }
  repo = repo ? resolve(repo) : tryRun(exec, 'git', ['rev-parse', '--show-toplevel'])?.trim();
  if (!repo || tryRun(exec, 'git', ['rev-parse', '--git-dir'], repo) === undefined) { fail(`error: not a git repo: ${repo ?? '(here)'}`); return 1; }
  const found = findBase(repo, base, exec);
  if (!found) { fail(base ? `error: base ref not found: ${base}` : 'error: no base ref (origin/HEAD, origin/main, origin/master all missing); pass -b <ref>'); return 1; }
  if (!base) fail(`warn: no -b given; MERGED checks against ${found}`);
  const home = deps.home ?? env.HOME ?? homedir();
  const result = audit({
    repo, base: found, exec,
    pulls: deps.pulls ?? loadPulls(repo, exec),
    owners: deps.owners ?? loadOwners(teamsDir ?? join(home, '.agent-teams', 'teams')),
    lastUsed: deps.lastUsed ?? loadSessions(db ?? join(home, '.local', 'share', 'opencode', 'opencode.db'), exec),
  });
  write(json ? JSON.stringify(result, null, 2) : format(result));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
