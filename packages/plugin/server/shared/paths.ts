// Where agent-teams keeps its files, and path helpers.
import { homedir } from 'node:os';
import { join } from 'node:path';

/** `~/.config/agent-teams` (`$XDG_CONFIG_HOME` honoured): what the user edits, such as the templates. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'agent-teams');
}

/** `~/.local/state/agent-teams` (`$XDG_STATE_HOME` honoured): what the plugin writes, the teams and their TEAM.md. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'agent-teams');
}

/** Expands a leading `~` to the user's home folder. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}
