// agent-teams: teams of Paseo agents with a charter, panes for opencode members, and the team's text in every member's prompt.
import type { PluginServerContext } from '@getpaseo/plugin/server';
import { DEFAULT_ITERM_CLI, teamSettings, type TeamSettings } from './shared/settings';
import { itermRunner } from './server/itermCli';
import { TeamPlugin } from './server/team/plugin';
import { TeamStore } from './server/team/store';
import { launchMemberTool } from './server/team/launch';
import { PermissionPolicy } from './server/team/permissions';
import { agentCardTool, taskTools } from './server/team/taskTools';
import { approveTeamTool } from './server/team/tools';
import { endTeamRpc, endTeamTool, resumeMemberTool, retireMemberTool } from './server/team/retireTools';
import { Retirer } from './server/team/retire';
import { TaskService, TaskStore } from './server/tasks';
import { WindowManager } from './server/team/windows';
import { setUpTemplates, templatesDir } from './server/teams/templates';

const log = (message: string) => console.log(`[agent-teams] ${message}`);

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(teamSettings);
  const defaults: TeamSettings = { templatesFolder: '', itermCli: DEFAULT_ITERM_CLI, openPanes: true };
  const read = async (): Promise<TeamSettings> => {
    const state = await settings.read();
    if (state.status === 'ready') return state.values;
    log(`settings are invalid (${state.error}); using the defaults`);
    return defaults;
  };
  const folder = async () => templatesDir(process.env, (await read()).templatesFolder);

  const store = new TeamStore();
  let retirer: Retirer;
  const tasks = new TaskService({ store: new TaskStore(id => store.folder(id)), teams: store, log, onCompleted: ({ team, label, message }) => retirer.noteCompleted(team, label, message) });
  const permissions = new PermissionPolicy({ store, log });
  const windows = new WindowManager({ run: itermRunner(async () => (await read()).itermCli), log });
  retirer = new Retirer({ store, tasks, windows, openPanes: async () => (await read()).openPanes, log });
  const plugin = new TeamPlugin({
    store,
    windows,
    retirer,
    settings: read,
    templatesDir: folder,
    memberTools: () => taskTools(tasks),
    orchestratorTools: ({ templatesDir: dir }) => [approveTeamTool(store, dir), launchMemberTool({ store, tasks }), agentCardTool(tasks), retireMemberTool(store, retirer), resumeMemberTool(store, retirer), endTeamTool(store, retirer)],
    log,
  });

  const install = async () => {
    const dir = await folder();
    const { error } = setUpTemplates(dir);
    log(error ? `could not set up the templates in ${dir}: ${error}` : `templates ready in ${dir}`);
  };
  void install();
  const stopWatching = settings.subscribe(() => install());

  const safely = (name: string, run: () => Promise<unknown>) => run().catch(error => log(`${name} failed: ${(error as Error).stack ?? error}`));

  server.addHook('agent.create.before', async ({ request }, { paseo }) => plugin.onCreateBefore(request, paseo));
  server.addHook('agent.open.before', async ({ request }) => plugin.onOpenBefore(request));
  server.addHook('agent.create.after', async ({ agent }, { paseo, signal }) => {
    await safely('agent.create.after', () => plugin.onCreateAfter(agent, paseo, signal));
  });
  server.addHook('agent.close.after', async ({ agent }) => {
    await safely('agent.close.after', () => plugin.onClosed(agent));
  });
  server.addHook('agent.archive.after', async ({ agent }, { paseo }) => {
    await safely('agent.archive.after', () => plugin.onArchived(agent, paseo));
  });
  server.handle(endTeamRpc, async ({ project }, { paseo }) => {
    const teamId = store.idOf(project);
    if (!store.get(teamId)) throw new Error(`No team ${project}: it has not been started on this machine.`);
    return retirer.endTeam(paseo, teamId);
  });

  server.addHook('agent.turn.before', async ({ agent }) => {
    await safely('agent.turn.before', async () => tasks.turnBefore(agent));
  });
  server.addHook('agent.turn.after', async ({ agent, outcome }, { paseo }) => {
    await safely('agent.turn.after', () => tasks.turnAfter(paseo, agent, outcome.kind));
    await safely('agent.turn.after (retire)', () => retirer.onTurnEnd(paseo, agent));
  });
  server.addHook('agent.permission.before', async ({ agent, request }, { paseo }) => {
    await safely('agent.permission.before', () => permissions.onPermission(paseo, agent, request));
  });

  return () => stopWatching();
}
