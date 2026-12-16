// Where a team's project folder may be. It never falls back to the cwd, $HOME or a temp folder (design invariant 5).
import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { expandHome } from '../shared';

/** The real path of `path`, or where it would be: the nearest existing parent's real path plus the rest. */
export function realish(path: string): string {
  const abs = resolve(path);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  return parent === abs ? abs : join(realish(parent), basename(abs));
}

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

export interface DirCheckOptions {
  allowDir?: boolean;
  cwd?: string;
  home?: string;
  tmpRoots?: string[];
}

/**
 * The absolute project folder for a `--dir` value, or an error: `/`, $HOME, the cwd and anything in a temp folder are
 * refused unless `allowDir` (`--allow-dir`).
 */
export function checkProjectDir(dir: string, options: DirCheckOptions = {}): string {
  const target = realish(expandHome(dir));
  if (options.allowDir) return target;
  const home = realish(options.home ?? homedir());
  const cwd = realish(options.cwd ?? process.cwd());
  const tmpRoots = (options.tmpRoots ?? [tmpdir(), '/tmp', '/var/tmp', '/private/tmp']).map(realish);
  const reason =
    target === realish('/') ? 'the root folder'
    : target === home ? 'your home folder'
    : target === cwd ? 'the current directory'
    : tmpRoots.some(root => inside(target, root)) ? 'a temporary folder'
    : undefined;
  if (reason) throw new Error(`${target} is ${reason}: a team needs a folder of its own (omit --dir for ~/.agent-teams/projects/<id>, or pass --allow-dir to use it anyway).`);
  return target;
}
