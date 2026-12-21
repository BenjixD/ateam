// Which directories a team member may reach without asking the user (T-875): its own worktree, the team's folder, the repository the
// charter assigns it and the OpenCode temp dir (where a reviewer checks a pull request out). Everything is read from what the plugin
// recorded about the agent (its roster entry, the team, the charter), never from what the request or the agent says about itself.
// A path counts only when every path the request names is inside one of those roots: a `..` segment, a pattern that is not a plain
// directory, a path the request does not name, a symlink out of a root, and a path that cannot be resolved all mean "ask".
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { charterMemberOf, type RosterMember, type Team } from '../model';
import { expandHome } from '../shared';

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The real path of `path`, symlinks included, or undefined when it cannot be told (fail closed). A path that does not exist yet is its nearest
 * existing parent's real path plus the rest, but a link that points nowhere, a loop or an unreadable folder is not resolved: unlike a missing
 * name, it may lead out of a root once its target exists.
 */
export function resolveClosed(path: string): string | undefined {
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

/** The directories `member` of `team` owns on this machine, as real paths; one that cannot be resolved is left out (nothing is then owned there). `folder` is the team's folder (the store's). */
export function ownRoots(team: Team, member: RosterMember, folder: string, tmp: string = tmpdir()): string[] {
  const charterMember = charterMemberOf(team.charter, member.label);
  const repo = charterMember?.repo ?? team.charter?.repo;
  const roots = [member.worktree?.path, folder, repo ? expandHome(repo) : undefined]
    .filter((root): root is string => typeof root === 'string' && root.startsWith('/'))
    .map(root => resolveClosed(root));
  roots.push(memberTempRoot(team.id, member.label, tmp));
  return [...new Set(roots.filter((root): root is string => root !== undefined))];
}

/**
 * The part of `ownRoots` that is the member's alone, as real paths: its own worktree and its own temp folder. The team folder and the charter's
 * repo are shared by many members, so they never decide who owns a directory inside them (insideOwnRoots).
 */
export function ownedOnly(team: Team, member: RosterMember, tmp: string = tmpdir()): string[] {
  const roots = [member.worktree?.path && member.worktree.path.startsWith('/') ? resolveClosed(member.worktree.path) : undefined, memberTempRoot(team.id, member.label, tmp)];
  return roots.filter((root): root is string => root !== undefined);
}

/**
 * The directories that belong to someone else: every other member's worktree, checkout and own folder under the OpenCode temp dir (members of the
 * charter that are not on the roster yet too), on this team and on any other, and the other teams' folders. Whatever root of the member matched,
 * a path inside one of them is not the member's unless a root of the member is itself inside it (its own worktree nested there).
 */
export function peerRoots(teams: readonly Team[], team: Team, member: RosterMember, folderOf: (teamId: string) => string, tmp: string = tmpdir()): string[] {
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
    for (const label of labels) if (!(other.id === team.id && label === member.label)) roots.push(memberTempDir(other.id, label, tmp));
  }
  const named = roots.filter((root): root is string => typeof root === 'string' && root.startsWith('/'));
  return [...new Set(named.flatMap(root => [resolve(root), resolveClosed(root)]).filter((root): root is string => root !== undefined))];
}

/** The directory a permission pattern names (`/dir/*` and `/dir/**` mean `/dir`), or undefined when it is not one plain absolute path. */
function directoryOf(pattern: string): string | undefined {
  const plain = pattern.trim().replace(/\/\*{1,2}$/, '');
  if (!plain.startsWith('/') || /[*?[\]{}]/.test(plain) || plain.split('/').includes('..')) return undefined;
  return plain;
}

/** The paths a request names: opencode's `patterns` and the file or parent directory in its metadata; for a request that only has a description, one path per line of it. */
export function requestPaths(request: { input?: unknown; description?: unknown }): string[] | undefined {
  const input = request.input as { patterns?: unknown; metadata?: Record<string, unknown> } | undefined;
  const named: unknown[] = [];
  if (Array.isArray(input?.patterns)) named.push(...input.patterns);
  for (const key of ['filepath', 'parentDir', 'path']) if (input?.metadata && key in input.metadata) named.push(input.metadata[key]);
  if (named.length === 0 && typeof request.description === 'string') named.push(...request.description.split('\n'));
  const paths = named.map(item => (typeof item === 'string' ? directoryOf(item) : undefined));
  return paths.length > 0 && paths.every((path): path is string => path !== undefined) ? paths : undefined;
}

/**
 * Whether a request names at least one path and every one is inside one of `roots` and not inside a peer's directory. Ownership wins over every
 * root: a path inside a peer's recorded directory asks, whichever root matched and even when that root is the peer's directory itself. The one
 * exception is the member's own recorded directory (`owned`: its worktree or temp folder) lying strictly inside the peer's, and then only that part.
 */
export function insideOwnRoots(request: { input?: unknown; description?: unknown }, roots: readonly string[], peers: readonly string[] = [], owned: readonly string[] = []): boolean {
  const paths = requestPaths(request);
  if (!paths || roots.length === 0) return false;
  return paths.every(path => {
    const real = resolveClosed(path);
    if (real === undefined) return false;
    if (!roots.some(root => inside(real, root))) return false;
    return peers.every(peer => !inside(real, peer) || owned.some(root => root !== peer && inside(root, peer) && inside(real, root)));
  });
}
