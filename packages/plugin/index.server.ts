// agent-teams: teams of Paseo agents with a charter, panes for opencode members, and the team's text in every member's prompt.
import type { PluginServerContext } from '@getpaseo/plugin/server';
import { DEFAULT_ITERM_CLI, teamSettings, type TeamSettings } from './shared/settings';
import { itermRunner } from './server/itermCli';
import { TeamPlugin } from './server/team/plugin';
import { TeamStore } from './server/team/store';
import { approveTeamTool } from './server/team/tools';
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
  const plugin = new TeamPlugin({
    store,
    windows: new WindowManager({ run: itermRunner(async () => (await read()).itermCli), log }),
    settings: read,
    templatesDir: folder,
    orchestratorTools: ({ templatesDir: dir }) => [approveTeamTool(store, dir)],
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
  server.addHook('agent.archive.after', async ({ agent }) => {
    await safely('agent.archive.after', () => plugin.onClosed(agent));
  });

  return () => stopWatching();
}
