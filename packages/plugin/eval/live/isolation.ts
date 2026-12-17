// What a calibration reviewer may touch. The reviewer's agent asks Paseo for a permission before it reads or runs something outside its
// folder; the runner answers each request with `decideAccess`: a path outside the job's folder (or `..`, `~`, a variable) is denied, never
// allowed. The key (`matrix.json`) and the defect list (`manifest.ts`) are also made unreadable for the length of the run (`lockFiles`).
import { chmodSync, existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

/** Read-only runtime paths the tools (git, node, a shell) need by name; nothing of the job or the checkout lives there. */
const RUNTIME = ['/usr/', '/bin/', '/sbin/', '/opt/homebrew/', '/dev/null', '/dev/stdout', '/dev/stderr', '/dev/stdin'];

export interface Access { allow: boolean; reason: string }

/** What a file tool writes (not where): the text of an edit is not a path the agent touches. */
const CONTENT = new Set(['content', 'newString', 'oldString', 'patch', 'diff', 'text']);

/** Every string in a request (name, title, input, command, file paths), leaf by leaf, so a newline or an escape does not glue two paths together. */
export function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const entry of value) strings(entry, out);
  else if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) if (!CONTENT.has(key) || typeof entry !== 'string') strings(entry, out);
  return out;
}

const canonical = (path: string): string => {
  const flat = resolve(path);
  try { return realpathSync(flat); } catch { return flat.replace(/^\/var\//, '/private/var/'); }
};

const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}${sep}`);

/**
 * Allows a request only when every path it names is inside `dir` or a read-only runtime path. A relative path is taken from `dir`
 * (the agent's working directory). Shell commands are read token by token, so a path in a command counts too; `..`, `~` and
 * variables are denied as they cannot be placed. This is a check on what the agent asks, not an operating-system sandbox: the files
 * that matter are also locked (`lockFiles`).
 */
export function decideAccess(request: unknown, dir: string): Access {
  const root = canonical(dir);
  const known = [dir, root];
  for (const text of strings(request)) {
    for (const token of text.split(/[\s"'`()<>|;&=,{}[\]]+/).filter(Boolean)) {
      if (/^~|\$\{?[A-Za-z_]|(^|\/)\.\.(\/|$)/.test(token)) return { allow: false, reason: `"${token.slice(0, 80)}" cannot be placed in the folder: use a plain path inside ${root}, no .., ~ or variables` };
      if ((!token.startsWith('/') && !isAbsolute(token)) || token === '/' || token === '//') continue;
      const path = canonical(token);
      if (known.some(base => inside(path, canonical(base))) || RUNTIME.some(prefix => token.startsWith(prefix))) continue;
      return { allow: false, reason: `${token.slice(0, 80)} is outside the folder ${root}: do the review with what is in it` };
    }
  }
  return { allow: true, reason: 'inside the folder' };
}

/** Makes files unreadable (mode 000) and returns what puts their modes back. A file that does not exist is skipped. */
export function lockFiles(paths: string[]): () => void {
  const saved = paths.filter(path => existsSync(path)).map(path => ({ path, mode: statSync(path).mode & 0o7777 }));
  for (const { path } of saved) chmodSync(path, 0o000);
  let restored = false;
  return () => { if (!restored) { restored = true; for (const { path, mode } of saved) chmodSync(path, mode); } };
}
