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

/** The directories `member` of `team` owns on this machine, real paths where they exist. `folder` is the team's folder (the store's). */
export function ownRoots(team: Team, member: RosterMember, folder: string, tmp: string = tmpdir()): string[] {
  const charterMember = charterMemberOf(team.charter, member.label);
  const repo = charterMember?.repo ?? team.charter?.repo;
  const roots = [member.worktree?.path, folder, repo ? expandHome(repo) : undefined, join(tmp, 'opencode')]
    .filter((root): root is string => typeof root === 'string' && root.startsWith('/'))
    .map(root => realish(root));
  return [...new Set(roots)];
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

/** Whether a request names at least one path and every one is inside one of `roots`. */
export function insideOwnRoots(request: { input?: unknown; description?: unknown }, roots: readonly string[]): boolean {
  const paths = requestPaths(request);
  if (!paths || roots.length === 0) return false;
  return paths.every(path => {
    let real: string;
    try {
      real = realish(path);
    } catch {
      return false;
    }
    return roots.some(root => inside(real, root));
  });
}
