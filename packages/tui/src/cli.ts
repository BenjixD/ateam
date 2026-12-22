import * as fs from 'node:fs';
import * as path from 'node:path';

/** What `agent install` writes as `ateam` (and `agent-teams`): `exec node "<checkout>/dist/agent-teams.mjs" "$@"`, the whole file. */
const SHIM = /^#!\/bin\/sh\nexec node "[^"\n]+agent-teams\.mjs" "\$@"\n$/;

/**
 * The plugin's command when none is named: `ateam` if the `ateam` first on PATH is this CLI's shim, else the `agent-teams` alias. A foreign
 * `ateam` (another tool, or a link to one) is never run in its place, and a command that starts and fails is never retried under the other name.
 */
export function defaultCli(pathEnv: string | undefined = process.env.PATH): 'ateam' | 'agent-teams' {
  for (const dir of (pathEnv ?? '').split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, 'ateam');
    try {
      if (!fs.statSync(file).isFile()) continue;
      return SHIM.test(fs.readFileSync(file, 'utf8')) ? 'ateam' : 'agent-teams';
    } catch {
      // not in this folder
    }
  }
  return 'agent-teams';
}
