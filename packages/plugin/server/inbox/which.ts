// Finding a program the way a shell would, plus the folders Homebrew and npm use: a daemon started at login has a short PATH.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const COMMON_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), join(homedir(), '.npm-global', 'bin')];

export function findProgram(name: string, options: { env?: NodeJS.ProcessEnv; extraDirs?: string[]; exists?: (path: string) => boolean } = {}): string | undefined {
  const dirs = [...(options.env ?? process.env).PATH?.split(':') ?? [], ...(options.extraDirs ?? COMMON_DIRS)].filter(Boolean);
  const exists = options.exists ?? existsSync;
  return dirs.map(dir => join(dir, name)).find(path => exists(path));
}
