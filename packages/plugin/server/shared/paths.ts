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

/** `~/.agent-teams` (`$AGENT_TEAMS_HOME` honoured): everything a team keeps, its workspace folders and its state. */
export function agentTeamsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_TEAMS_HOME || join(homedir(), '.agent-teams');
}

/** `~/.agent-teams/teams`: one folder per team id with team.json, TEAM.md, tasks, events and history. */
export function teamsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentTeamsHome(env), 'teams');
}

/** The teams folder before state moved to `~/.agent-teams/teams`: read-only, for teams not migrated yet. */
export function legacyTeamsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), 'teams');
}

/** Expands a leading `~` to the user's home folder. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}
