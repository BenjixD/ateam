import { focusMemberPane, openPr, type RunCommand } from './actions';
import type { PrStore } from './store';
import { prSection } from './view';

export interface CommandUi {
  toast(message: string, variant?: 'error' | 'info' | 'success'): void;
  select(title: string, options: { title: string; description?: string; footer?: string; value: string }[]): Promise<string | undefined>;
}

export interface PrCommandDeps {
  store: PrStore;
  members: () => { label: string; paneSessionId?: string }[];
  runCommand: RunCommand;
  /** The command that runs iterm-mcp (actions.ts: resolveItermMcp). */
  itermMcp: string;
  ui: CommandUi;
  /** Whether the sidebar is showing a team in this session. */
  enabled: () => boolean;
  now?: () => number;
}

/** What a row click and the palette commands do, over the store: nothing here reads GitHub, except `refresh`. */
export function prActions(deps: PrCommandDeps) {
  const { store, ui } = deps;
  const report = (result: { ok: boolean; message: string }) => { if (!result.ok) ui.toast(result.message, 'error'); };

  const open = async (url: string) => report(await openPr({ url, number: store.getState().prs.find(p => p.url === url)?.number ?? 0 }, deps.runCommand));
  const focus = async (member: string) => report(await focusMemberPane(member, deps.members(), deps.itermMcp, deps.runCommand));

  const commands = [
    {
      id: 'agent-teams.open-pr', title: 'Team: open PR', group: 'Team', palette: true, enabled: deps.enabled,
      run: async () => {
        const rows = prSection(store.getState(), (deps.now ?? Date.now)()).rows.filter(r => r.tone !== 'muted');
        if (rows.length === 0) return ui.toast('No open PRs tracked by this team', 'info');
        if (rows.length === 1) return open(rows[0].url);
        const url = await ui.select('Open PR', rows.map(r => ({ title: `#${r.number} ${r.member}`, description: r.text, footer: r.ready ? 'ready to merge' : undefined, value: r.url })));
        if (url) await open(url);
      },
    },
    {
      id: 'agent-teams.refresh-prs', title: 'Team: refresh PRs now', group: 'Team', palette: true, enabled: deps.enabled,
      run: async () => {
        await store.refresh();
        const errors = Object.values(store.getState().errors);
        if (errors.length > 0) ui.toast(`Could not refresh PRs: ${errors[0]}`, 'error');
      },
    },
  ];
  return { open, focus, commands };
}
