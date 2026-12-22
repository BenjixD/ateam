// The agent-teams sidebar for OpenCode's TUI: one plugin, its sections over one shared store. It draws only in the session that is
// a team's orchestrator (the team.json whose orchestrator.sessionId is this session) and nothing in any other.
import { Plugin } from '@opencode/plugin/tui';
import { createSignal } from 'solid-js';
import { approvalFailure, approvalOptions, approvalToast, changeApproval } from './approval';
import { DEFAULT_ITERM_CLI, openMemberPane, openPr, paneFailure, paneToast, type Actions } from './actions';
import { needsYou, prViews } from './derive';
import { needsGroups, notesGroups, toggled, toggledAll } from './groups';
import { Core, DEFAULT_GH_INTERVAL_MS, type PollCache } from './core';
import { defaultTeamsDir } from './locate';
import { GoalDialog } from './goalDialog';
import { agentsFile, PaseoMonitor, paseoHome, reconnectMessage } from './paseo';
import { SidebarContent, SidebarFooter, type Sections } from './view';

const sectionsOf = (options: Readonly<Record<string, any>>): Sections => {
  const off = Array.isArray(options.hide) ? new Set<string>(options.hide) : new Set<string>();
  return { needs: !off.has('needs'), members: !off.has('members'), prs: !off.has('prs'), spend: !off.has('spend'), notes: !off.has('notes'), goals: !off.has('goals'), footer: !off.has('footer') };
};

const SECTION_TITLE = { needs: 'Needs you', notes: 'Team notes' } as const;

const minutes = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 60_000 : DEFAULT_GH_INTERVAL_MS);

export default Plugin.define({
  id: 'agent-teams.sidebar',
  setup(context) {
    const options = context.options;
    const sections = sectionsOf(options);
    const [cache, updateCache] = context.storage.store<{ teams: Record<string, PollCache> }>('polls', { initial: { teams: {} } });
    const core = new Core({
      teamsDir: typeof options.teamsDir === 'string' ? options.teamsDir : undefined,
      ghIntervalMs: minutes(options.ghIntervalMinutes),
      cache: {
        load: teamId => cache.teams[teamId],
        save: (teamId, value) => void updateCache(draft => { draft.teams[teamId] = value; }).catch(() => {}),
      },
      log: message => console.error(`agent-teams sidebar: ${message}`),
    });
    const [version, setVersion] = createSignal(0);
    core.onChange(() => setVersion(value => value + 1));
    core.start();
    const paseo = new PaseoMonitor({ localHome: typeof options.paseoBin === 'string' ? undefined : paseoHome(), sharedFile: agentsFile(typeof options.teamsDir === 'string' ? options.teamsDir : defaultTeamsDir()), paseo: typeof options.paseoBin === 'string' ? options.paseoBin : undefined, cli: typeof options.agentTeamsCli === 'string' ? options.agentTeamsCli : undefined });
    paseo.onChange(() => setVersion(value => value + 1));
    // A terminal that gets the focus shows the dot as it is now, not as it was up to 30 s ago.
    const onFocus = () => paseo.refreshNow();
    context.renderer.on('focus', onFocus);
    const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set());
    const toggleGroup = (key: string) => setExpanded(current => toggled(current, key));

    const toast = (message: string, variant: 'error' | 'info' | 'success' = 'error') => context.ui.toast.show({ title: 'Team', message, variant });
    const itermCli = typeof options.itermCli === 'string' ? options.itermCli : DEFAULT_ITERM_CLI;
    const actions: Actions = {
      openPr: url => void openPr(url).catch(error => toast(`Could not open the PR: ${(error as Error).message}`)),
      openPane: (sessionID, label, paneId) => {
        const team = core.teamFor(sessionID);
        if (!team) return toast(`${label}: this session has no team`, 'info');
        void openMemberPane(team.id, label, paneId, { itermCli, agentTeamsCli: typeof options.agentTeamsCli === 'string' ? options.agentTeamsCli : undefined })
          .then(shown => { const message = paneToast(label, shown); if (message) toast(message, 'info'); })
          .catch(error => toast(paneFailure(label, error, typeof options.agentTeamsCli === 'string' ? options.agentTeamsCli : undefined)));
      },
    };

    const session = (): string | undefined => {
      const route = context.ui.router.current();
      return route.type === 'session' && core.teamFor(route.sessionID) ? route.sessionID : undefined;
    };
    const snapshotOf = (sessionID: string) => {
      const view = core.view(sessionID);
      return view && view.snapshot.ok ? { view, snapshot: view.snapshot.snapshot } : undefined;
    };

    const openGoal = (sessionID: string, goalID: string) => {
      const goal = snapshotOf(sessionID)?.snapshot.goals.find(entry => entry.id === goalID);
      if (!goal) return toast('That goal is no longer in the snapshot', 'info');
      context.ui.dialog.show(() => <GoalDialog context={context} goal={goal} />);
      context.ui.dialog.set({ size: 'xlarge' });
    };

    const reconnect = async (sessionID: string) => {
      const link = paseo.get(sessionID);
      if (link.busy) return toast('Already reconnecting', 'info');
      const result = await paseo.reconnect(
        sessionID,
        () => context.ui.dialog.confirm({
          title: 'Reconnect to Paseo',
          message: reconnectMessage(link.state, sessionID, typeof options.agentTeamsCli === 'string' ? options.agentTeamsCli : undefined),
          label: { confirm: 'Reconnect', cancel: 'Cancel' },
        }).then(answer => !!answer),
        why => context.ui.dialog.confirm({
          title: 'Recover the orchestrator?',
          message: `${why}\n\n--recover archives this orchestrator's Paseo record and imports the session again. Do it?`,
          label: { confirm: 'Recover', cancel: 'Leave it' },
        }).then(answer => !!answer),
      );
      if (result) toast(result.ok ? 'Reconnected to Paseo' : `Reconnect failed: ${result.text}`, result.ok ? 'success' : 'error');
    };
    const pickApproval = async (sessionID: string) => {
      const team = core.teamFor(sessionID);
      if (!team) return toast('This session has no team', 'info');
      try {
        const result = await changeApproval({
          team,
          select: current => context.ui.dialog.select({ title: 'Permission mode', current: current ?? 'supervised', options: approvalOptions(current) }),
          confirm: message => context.ui.dialog.confirm({ title: 'Autopilot?', message, label: { confirm: 'Autopilot', cancel: 'Cancel' } }).then(answer => !!answer),
          agentTeamsCli: typeof options.agentTeamsCli === 'string' ? options.agentTeamsCli : undefined,
        });
        if (result) toast(approvalToast(result), result.changed ? 'success' : 'info');
      } catch (error) {
        toast(approvalFailure(error));
      }
    };
    const copyId = (sessionID: string) => {
      const copied = context.renderer.copyToClipboardOSC52(sessionID);
      toast(copied ? `Copied ${sessionID}` : sessionID, copied ? 'success' : 'info');
    };

    const groupsOf = (sessionID: string) => {
      const found = snapshotOf(sessionID);
      if (!found) return [];
      return [...needsGroups(needsYou(found.snapshot, prViews(found.snapshot, found.view.prs).open)), ...notesGroups(found.snapshot)];
    };

    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'agent-teams.open-pr',
          title: 'Team: open PR',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            const found = id && snapshotOf(id);
            if (!found) return;
            const open = prViews(found.snapshot, found.view.prs).open;
            if (open.length === 0) return toast('No open PRs tracked by this team', 'info');
            if (open.length === 1) return actions.openPr(open[0].pr.url);
            const url = await context.ui.dialog.select({
              title: 'Open PR',
              options: open.map(entry => ({ title: `#${entry.pr.number} ${entry.pr.member ?? ''}`.trim(), description: entry.title, value: entry.pr.url, footer: entry.ready ? 'ready to merge' : undefined })),
            });
            if (url) actions.openPr(url);
          },
        },
        {
          id: 'agent-teams.focus-pane',
          title: 'Team: open member pane',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            const found = id && snapshotOf(id);
            if (!found) return;
            const members = found.snapshot.members;
            if (members.length === 0) return toast('This team has no members', 'info');
            const label = await context.ui.dialog.select({
              title: 'Open pane',
              options: members.map(member => ({ title: member.label, value: member.label, description: member.state })),
            });
            const member = members.find(entry => entry.label === label);
            if (member && id) actions.openPane(id, member.label, member.paneId);
          },
        },
        {
          id: 'agent-teams.show-goal',
          title: 'Team: show a goal',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            const goals = (id && snapshotOf(id)?.snapshot.goals.filter(goal => goal.status === 'active')) || [];
            if (!id || goals.length === 0) return toast('No active goals', 'info');
            const goalID = goals.length === 1 ? goals[0].id : await context.ui.dialog.select({ title: 'Show a goal', options: goals.map(goal => ({ title: goal.id, description: goal.title, value: goal.id })) });
            if (goalID) openGoal(id, goalID);
          },
        },
        {
          id: 'agent-teams.toggle-list',
          title: 'Team: expand or collapse a list',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            const groups = id ? groupsOf(id) : [];
            if (groups.length === 0) return toast('Nothing to expand', 'info');
            const key = await context.ui.dialog.select({
              title: 'Expand or collapse',
              options: groups.map(group => ({ title: group.label, value: group.key, description: `${SECTION_TITLE[group.section]}, ${expanded().has(group.key) ? 'open' : 'closed'}` })),
            });
            if (key) toggleGroup(key);
          },
        },
        {
          id: 'agent-teams.toggle-all-lists',
          title: 'Team: expand or collapse all lists',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            if (id) setExpanded(current => toggledAll(current, groupsOf(id)));
          },
        },
        {
          id: 'agent-teams.paseo-reconnect',
          title: 'Team: reconnect to Paseo',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            if (id) await reconnect(id);
          },
        },
        {
          id: 'agent-teams.permission-mode',
          title: 'Team: change the permission mode',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            if (id) await pickApproval(id);
          },
        },
        {
          id: 'agent-teams.copy-session-id',
          title: 'Team: copy session id',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            if (id) copyId(id);
          },
        },
        {
          id: 'agent-teams.refresh',
          title: 'Team: refresh PRs now',
          group: 'Team',
          palette: true,
          enabled: () => !!session(),
          run: async () => {
            const id = session();
            if (id) await core.refresh(id);
          },
        },
      ],
    }));

    const shared = { context, core, version, actions, paseo, reconnect: (id: string) => void reconnect(id), pickApproval: (id: string) => void pickApproval(id), copyId, sections, expanded, toggleGroup, openGoal };
    const releases = [
      context.ui.slot({ append: 'sidebar.content', render: ({ sessionID }) => <SidebarContent {...shared} sessionID={sessionID} /> }),
      ...(sections.footer ? [context.ui.slot({ append: 'sidebar.footer', render: ({ sessionID }) => <SidebarFooter {...shared} sessionID={sessionID} /> })] : []),
    ];
    return () => {
      for (const release of releases) release();
      context.renderer.off('focus', onFocus);
      core.stop();
    };
  },
});
