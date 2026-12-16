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

/** `~/.agent-teams` (`$AGENT_TEAMS_HOME` overrides it): where every team keeps its folder and its state. */
export function agentTeamsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_TEAMS_HOME?.trim() || join(homedir(), '.agent-teams');
}

/** `~/.agent-teams/teams`: one folder per team id with team.json, TEAM.md, the tasks, the events and the history. */
export function teamsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentTeamsHome(env), 'teams');
}

/** `~/.agent-teams/projects`: one folder per team id, the team's working folder. */
export function projectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentTeamsHome(env), 'projects');
}

/** The default project folder of a team. */
export function projectDir(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(projectsDir(env), id);
}

/** Where teams were kept before `~/.agent-teams`: read only, and what `team migrate` copies from. */
export function legacyTeamsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), 'teams');
}

/** Expands a leading `~` to the user's home folder. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}
