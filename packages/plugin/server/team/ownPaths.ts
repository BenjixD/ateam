// Which directories a team member may reach without asking the user (T-875): its own worktree, the team's folder, the repository the
// charter assigns it and the OpenCode temp dir (where a reviewer checks a pull request out). Everything is read from what the plugin
// recorded about the agent (its roster entry, the team, the charter), never from what the request or the agent says about itself.
// A path counts only when every path the request names is inside one of those roots: a `..` segment, a pattern that is not a plain
// directory, a path the request does not name, or a symlink out of a root all mean "ask".
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { charterMemberOf, type RosterMember, type Team } from '../model';
import { expandHome } from '../shared';
import { realish } from '../adopt/dirs';

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** The directory the OpenCode temp folder keeps for one member of one team: the only part of it that is the member's (the folder itself is shared by every agent). */
export const memberTempDir = (teamId: string, label: string, tmp: string = tmpdir()): string => join(tmp, 'opencode', 'agent-teams', teamId, label);

/** The directories `member` of `team` owns on this machine, real paths where they exist. `folder` is the team's folder (the store's). */
export function ownRoots(team: Team, member: RosterMember, folder: string, tmp: string = tmpdir()): string[] {
  const charterMember = charterMemberOf(team.charter, member.label);
  const repo = charterMember?.repo ?? team.charter?.repo;
  const roots = [member.worktree?.path, folder, repo ? expandHome(repo) : undefined, memberTempDir(team.id, member.label, tmp)]
    .filter((root): root is string => typeof root === 'string' && root.startsWith('/'))
    .map(root => realish(root));
  return [...new Set(roots)];
}

/**
 * The directories that belong to someone else: every other member's worktree and checkout, on this team and on any other, and the other
 * teams' folders. A root of the member that holds one of them (a charter repo or team folder above a peer's worktree) does not make it the member's.
 */
export function peerRoots(teams: readonly Team[], team: Team, member: RosterMember, folderOf: (teamId: string) => string): string[] {
  const roots: Array<string | undefined> = [];
  for (const other of teams) {
    if (other.id !== team.id) roots.push(folderOf(other.id));
    for (const m of other.members) if (!(other.id === team.id && m.label === member.label)) roots.push(m.worktree?.path);
    for (const c of other.charter?.members ?? []) if (!(other.id === team.id && c.label === member.label)) roots.push(c.checkout?.path);
  }
  return [...new Set(roots.filter((root): root is string => typeof root === 'string' && root.startsWith('/')).map(root => realish(root)))];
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
 * Whether a request names at least one path and every one is inside one of `roots` and not inside a peer's directory: a path under a
 * peer root counts only when a root of the member is itself inside that peer root (its own worktree nested there).
 * `lexical`: the paths are on another machine, so they are compared as written (no real paths), `..` already refused.
 */
export function insideOwnRoots(request: { input?: unknown; description?: unknown }, roots: readonly string[], peers: readonly string[] = [], lexical = false): boolean {
  const paths = requestPaths(request);
  if (!paths || roots.length === 0) return false;
  return paths.every(path => {
    let real: string;
    try {
      real = lexical ? path : realish(path);
    } catch {
      return false;
    }
    const mine = roots.filter(root => inside(real, root));
    if (mine.length === 0) return false;
    return peers.every(peer => !inside(real, peer) || mine.some(root => inside(root, peer)));
  });
}
