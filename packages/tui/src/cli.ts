import * as fs from 'node:fs';
import * as path from 'node:path';

/** What `agent install` writes as `ateam` (and `agent-teams`): `exec node "<checkout>/dist/agent-teams.mjs" "$@"`, the whole file. */
const SHIM = /^#!\/bin\/sh\nexec node "[^"\n]+agent-teams\.mjs" "\$@"\n$/;

const runnable = (file: string): boolean => {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The plugin's command when none is named: the absolute path of the `ateam` the system would run (the first executable file called `ateam` on
 * PATH, an empty entry meaning the current folder, as `execvp` reads it) if that file is this CLI's shim; else the `agent-teams` alias. A
 * foreign `ateam`, a link to one, or a shim that is not executable is never taken for it, and the path means no second lookup can land elsewhere.
 * A command that starts and fails is never retried under the other name.
 */
export function defaultCli(pathEnv: string | undefined = process.env.PATH): string {
  for (const entry of (pathEnv ?? '').split(path.delimiter)) {
    const file = path.resolve(entry || '.', 'ateam');
    if (!runnable(file)) continue;
    try {
      return SHIM.test(fs.readFileSync(file, 'utf8')) ? file : 'agent-teams';
    } catch {
      return 'agent-teams';
    }
  }
  return 'agent-teams';
}

/** The command as the user types it: `ateam`, not the path `defaultCli` found it at. */
export const cliName = (cli: string): string => path.basename(cli);
