// Which directories a team member may reach without asking the user: its own worktree, the team's folder, the repository the
// charter assigns it and the OpenCode temp dir (where a reviewer checks a pull request out). Everything is read from what the plugin
// recorded about the agent (its roster entry, the team, the charter), never from what the request or the agent says about itself.
// A path counts only when every path the request names is inside one of those roots: a `..` segment, a pattern that is not a plain
// directory, a path the request does not name, a symlink out of a root, and a path that cannot be resolved all mean "ask".
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { charterMemberOf, type FolderGrant, type RosterMember, type Team } from '../model';
import { expandHome } from '../shared';

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The real path of `path`, symlinks included, or undefined when it cannot be told (fail closed). A path that does not exist yet is its nearest
 * existing parent's real path plus the rest, but a link that points nowhere, a loop or an unreadable folder is not resolved: unlike a missing
 * name, it may lead out of a root once its target exists.
 */
function resolveClosed(path: string): string | undefined {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
  }
  try {
    lstatSync(abs);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
  }
  const parent = dirname(abs);
  if (parent === abs) return undefined;
  const real = resolveClosed(parent);
  return real === undefined ? undefined : join(real, basename(abs));
}

const plainName = (name: string) => name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');

/**
 * The temp folders an OpenCode session of this machine may be using: the daemon's own (`tmpdir()`), the `TMPDIR` it was started with, and the
 * system's `/tmp`. The agent runs in its own process, whose temp folder is not always the daemon's (a daemon started at login has none, and on
 * macOS `/var` and `/tmp` are links into `/private`): each is taken as the real path it leads to, so two spellings of one folder are one.
 */
export function tempBases(tmp?: string): string[] {
  const named = tmp !== undefined ? [tmp] : [tmpdir(), process.env.TMPDIR, '/tmp'];
  const real = named.filter((dir): dir is string => typeof dir === 'string' && dir.startsWith('/')).map(dir => resolveClosed(dir) ?? resolve(dir));
  return [...new Set(real)];
}

/** The directory the OpenCode temp folder keeps for one member of one team: the only part of it that is the member's (the folder itself is shared by every agent). */
export const memberTempDir = (teamId: string, label: string, tmp: string = tmpdir()): string => join(tmp, 'opencode', 'agent-teams', teamId, label);

/**
 * The member's own folder under the OpenCode temp dir as a real path, or undefined: only when it is exactly where its name says, under the real
 * temp folder. A link anywhere on the way (the shared `opencode` folder, `agent-teams`, the team's, the member's own) that leads elsewhere makes
 * it no root, and so does a team id or label that is not one plain name.
 */
export function memberTempRoot(teamId: string, label: string, tmp: string = tmpdir()): string | undefined {
  if (!plainName(teamId) || !plainName(label)) return undefined;
  const base = resolveClosed(tmp);
  if (base === undefined) return undefined;
  const expected = memberTempDir(teamId, label, base);
  return resolveClosed(expected) === expected ? expected : undefined;
}

/** The member's own folder under each temp folder an OpenCode session may be using (`tempBases`), as real paths. */
const memberTempRoots = (teamId: string, label: string, tmp?: string): string[] =>
  tempBases(tmp).map(base => memberTempRoot(teamId, label, base)).filter((root): root is string => root !== undefined);

/**
 * The folder a reviewer makes its checkouts of a pull request in (`<temp>/opencode/rc`) of each temp folder, as a real path, where it is exactly where its name
 * says. Nothing else of `<temp>/opencode` is granted: not the folder itself, not `agent-teams/` (the members' own folders, which `peerRoots` keeps the owner's), not other scratch.
 */
function reviewCheckoutRoots(tmp?: string): string[] {
  return tempBases(tmp).map(base => join(base, 'opencode', 'rc')).filter(dir => resolveClosed(dir) === dir);
}

const ABSOLUTE_PATH = /(?:~|\/)[^\s,;:()'"`]*/g;

/**
 * The repositories a member works in: the repo of its charter entry, the charter's, the one its worktree was made from, and the repositories the
 * charter's rules name on a "Repos:" line (a charter written before it had a `repo` field says them only there). A path in the rules counts only when it is a
 * git checkout (it has a `.git`), so a path in free text is never a root by itself (one in a charter field is the user's own record).
 */
export function repoPathsOf(team: Team, member: RosterMember): string[] {
  const charterMember = charterMemberOf(team.charter, member.label);
  const recorded = [charterMember?.repo, team.charter?.repo, member.worktree?.repo].filter((repo): repo is string => typeof repo === 'string');
  const fromRules: string[] = [];
  for (const line of (team.charter?.rules ?? '').split('\n')) {
    if (!/^\s*(?:[-*]\s*)?repos?\s*:/i.test(line)) continue;
    for (const [match] of line.matchAll(ABSOLUTE_PATH)) fromRules.push(match.replace(/[.]+$/, ''));
  }
  const repos = [...recorded.map(repo => expandHome(repo)), ...fromRules.map(repo => expandHome(repo)).filter(repo => existsSync(join(repo, '.git')))].filter(repo => repo.startsWith('/'));
  return [...new Set(repos.map(repo => resolveClosed(repo)).filter((repo): repo is string => repo !== undefined))];
}

/**
 * Where a repository's worktrees live by the usual convention: the folder beside it named `<repo>-wt` or `<repo>-worktrees`, and `<repo>/.worktrees`,
 * those that exist. A worktree a member makes there for itself (`git worktree add`) is not on the roster, and it does not exist yet when the
 * first request for it comes, so the folder is what the plugin can know.
 */
export function worktreeHomes(repos: readonly string[]): string[] {
  const homes: Array<string | undefined> = [];
  for (const repo of repos) {
    for (const home of [`${repo}-wt`, `${repo}-worktrees`, join(repo, '.worktrees')]) homes.push(existsSync(home) ? resolveClosed(home) : undefined);
  }
  return [...new Set(homes.filter((home): home is string => home !== undefined))];
}

/**
 * The member a folder directly inside a worktree home belongs to, by its name: the member's label, or the label and a dash and more (`coder-2-notify`
 * is coder-2's); of two labels that both fit, the longer. undefined: no member's name, so anyone's.
 */
function homeChildOwner(name: string, labels: readonly string[]): string | undefined {
  const fits = labels.filter(label => name === label || name.startsWith(`${label}-`));
  return fits.sort((a, b) => b.length - a.length)[0];
}

/** The directories `member` of `team` owns on this machine, as real paths; one that cannot be resolved is left out (nothing is then owned there). `folder` is the team's folder (the store's). */
export function ownRoots(team: Team, member: RosterMember, folder: string, tmp?: string): string[] {
  const roots = [member.worktree?.path, folder, ...repoPathsOf(team, member)]
    .filter((root): root is string => typeof root === 'string' && root.startsWith('/'))
    .map(root => resolveClosed(root));
  roots.push(...memberTempRoots(team.id, member.label, tmp), ...reviewCheckoutRoots(tmp), ...worktreeHomes(repoPathsOf(team, member)));
  return [...new Set(roots.filter((root): root is string => root !== undefined))];
}

/**
 * The part of `ownRoots` that is the member's alone, as real paths: its own worktree and its own temp folder. The team folder and the charter's
 * repo are shared by many members, so they never decide who owns a directory inside them (insideOwnRoots).
 */
export function ownedOnly(team: Team, member: RosterMember, tmp?: string): string[] {
  const roots = [member.worktree?.path && member.worktree.path.startsWith('/') ? resolveClosed(member.worktree.path) : undefined, ...memberTempRoots(team.id, member.label, tmp)];
  return roots.filter((root): root is string => root !== undefined);
}

/**
 * The directories that belong to someone else: every other member's worktree, checkout and own folder under the OpenCode temp dir (members of the
 * charter that are not on the roster yet too), on this team and on any other, and the other teams' folders. Whatever root of the member matched,
 * a path inside one of them is not the member's unless a root of the member is itself inside it (its own worktree nested there).
 */
export function peerRoots(teams: readonly Team[], team: Team, member: RosterMember, folderOf: (teamId: string) => string, tmp?: string): string[] {
  const roots: Array<string | undefined> = [];
  for (const other of teams) {
    if (other.id !== team.id) roots.push(folderOf(other.id));
    const labels = new Set<string>();
    for (const m of other.members) {
      labels.add(m.label);
      if (!(other.id === team.id && m.label === member.label)) roots.push(m.worktree?.path);
    }
    for (const c of other.charter?.members ?? []) {
      labels.add(c.label);
      if (!(other.id === team.id && c.label === member.label)) roots.push(c.checkout?.path);
    }
    for (const label of labels) if (!(other.id === team.id && label === member.label)) for (const base of tempBases(tmp)) roots.push(memberTempDir(other.id, label, base));
  }
  const named = roots.filter((root): root is string => typeof root === 'string' && root.startsWith('/'));
  return [...new Set(named.flatMap(root => [resolve(root), resolveClosed(root)]).filter((root): root is string => root !== undefined))];
}

/** The directories of every other team (its folder, its members' worktrees, checkouts and temp folders): what no member of `team` reaches without the user. */
export function otherTeamRoots(teams: readonly Team[], team: Team, folderOf: (teamId: string) => string, tmp?: string): string[] {
  return peerRoots(teams.filter(other => other.id !== team.id), team, { label: '' } as RosterMember, folderOf, tmp);
}

/** Whether any path the request names, glob or `..` included (read up to its first glob, normalised), is inside one of `roots`. A request that names no path is not. */
export function touchesRoots(request: { input?: unknown; description?: unknown }, roots: readonly string[]): boolean {
  return namedPaths(request).some(named => {
    const plain = named.trim().split(/[*?[\]{}]/)[0]!.replace(/\/+$/, '');
    if (!plain.startsWith('/')) return false;
    const real = resolveClosed(plain);
    return roots.some(root => inside(resolve(plain), root) || (real !== undefined && inside(real, root)));
  });
}

/** The directory a permission pattern names (`/dir/*` and `/dir/**` mean `/dir`), or undefined when it is not one plain absolute path. */
function directoryOf(pattern: string): string | undefined {
  const plain = pattern.trim().replace(/\/\*{1,2}$/, '');
  if (!plain.startsWith('/') || /[*?[\]{}]/.test(plain) || plain.split('/').includes('..')) return undefined;
  return plain;
}

/** What a request names as paths, as written: opencode's `patterns` and the file or parent directory in its metadata; for a request that only has a description, one per line of it. */
export function namedPaths(request: { input?: unknown; description?: unknown }): string[] {
  const input = request.input as { patterns?: unknown; metadata?: Record<string, unknown> } | undefined;
  const named: unknown[] = [];
  if (Array.isArray(input?.patterns)) named.push(...input.patterns);
  for (const key of ['filepath', 'parentDir', 'path']) if (input?.metadata && key in input.metadata) named.push(input.metadata[key]);
  if (named.length === 0 && typeof request.description === 'string') named.push(...request.description.split('\n'));
  return named.filter((item): item is string => typeof item === 'string');
}

/** The directories a request names, or undefined when it names none or any of them is not one plain absolute path. */
export function requestPaths(request: { input?: unknown; description?: unknown }): string[] | undefined {
  const input = request.input as { patterns?: unknown; metadata?: Record<string, unknown> } | undefined;
  const count = (Array.isArray(input?.patterns) ? input.patterns.length : 0) + ['filepath', 'parentDir', 'path'].filter(key => input?.metadata && key in input.metadata).length;
  const named = namedPaths(request);
  const paths = named.map(item => directoryOf(item));
  return paths.length > 0 && (count === 0 || named.length === count) && paths.every((path): path is string => path !== undefined) ? paths : undefined;
}

/** What decides who a folder inside a worktree home belongs to (`homeChildOwner`): the homes, the labels of every member of the team (roster and charter), and the member asking. */
export interface HomeNames {
  homes: readonly string[];
  labels: readonly string[];
  me: string;
}

/** Whether `real` is inside a worktree home, in a folder whose name is another member's. */
function inPeersHomeFolder(real: string, names: HomeNames | undefined): boolean {
  if (!names) return false;
  for (const home of names.homes) {
    if (!inside(real, home) || real === home) continue;
    const name = real.slice(home.length + 1).split(sep)[0]!;
    const owner = homeChildOwner(name, names.labels);
    if (owner !== undefined && owner !== names.me) return true;
  }
  return false;
}

/**
 * Whether a request names at least one path and every one is inside one of `roots` and not inside a peer's directory. Ownership wins over every
 * root: a path inside a peer's recorded directory asks, whichever root matched and even when that root is the peer's directory itself. The one
 * exception is the member's own recorded directory (`owned`: its worktree or temp folder) lying strictly inside the peer's, and then only that part.
 * A folder of a worktree home named for another member (`names`) is that member's, recorded or not.
 */
export function insideOwnRoots(request: { input?: unknown; description?: unknown }, roots: readonly string[], peers: readonly string[] = [], owned: readonly string[] = [], names?: HomeNames): boolean {
  const paths = requestPaths(request);
  if (!paths || roots.length === 0) return false;
  return paths.every(path => {
    const real = resolveClosed(path);
    if (real === undefined) return false;
    if (!roots.some(root => inside(real, root))) return false;
    if (inPeersHomeFolder(real, names) && !owned.some(root => inside(real, root))) return false;
    return peers.every(peer => !inside(real, peer) || owned.some(root => root !== peer && inside(root, peer) && inside(real, root)));
  });
}

/** Whether every path the request names is inside one of `folders` (compared as real paths, so a link out of a folder does not count). */
export function insideFolders(request: { input?: unknown; description?: unknown }, folders: readonly string[]): boolean {
  return insideGrants(request, folders.map(folder => resolveClosed(folder)).filter((real): real is string => real !== undefined));
}

/**
 * The folders the user let `label` reach, as the real paths they were granted for. A grant belongs to the member, so it outlives a replaced agent;
 * it lasts as long as the orchestrator session it was given in (one granted in another session no longer counts).
 */
export function folderGrantsOf(team: Team | undefined, label: string): string[] {
  const session = team?.orchestrator?.sessionId;
  return (team?.folderGrants ?? []).filter(g => g.label === label && (!g.session || !session || g.session === session)).map(g => g.dir);
}

/** Whether every path the request names is inside a folder the user granted: a grant covers the folder and everything under it, whoever else's it is. */
export function insideGrants(request: { input?: unknown; description?: unknown }, grants: readonly string[]): boolean {
  const paths = requestPaths(request);
  if (!paths || grants.length === 0) return false;
  return paths.every(path => {
    const real = resolveClosed(path);
    return real !== undefined && grants.some(grant => inside(real, grant));
  });
}

/** The real folders a request names (what a grant for it covers), or undefined when it names none the plugin can resolve. */
export function grantedDirs(request: { input?: unknown; description?: unknown }): string[] | undefined {
  const paths = requestPaths(request);
  if (!paths) return undefined;
  const real = paths.map(path => resolveClosed(path));
  return real.every((dir): dir is string => dir !== undefined) ? [...new Set(real)] : undefined;
}

/** Records the user's folder grants for a member, inside an update of the team record (once per folder). */
export function applyFolderGrants(team: Team, member: { label: string; agentId: string }, dirs: readonly string[], anchor: string): void {
  const kept = (team.folderGrants ?? []).filter(g => !(g.label === member.label && dirs.includes(g.dir)));
  const grantedAt = new Date().toISOString();
  team.folderGrants = [...kept, ...dirs.map((dir): FolderGrant => ({ label: member.label, agentId: member.agentId, dir, grantedAt, anchor, ...(team.orchestrator?.sessionId ? { session: team.orchestrator.sessionId } : {}) }))];
}
