// agent-teams: teams of Paseo agents with a charter, panes for opencode members, and the team's text in every member's prompt.
import type { PluginServerContext } from '@getpaseo/plugin/server';
import { DEFAULT_ITERM_CLI, teamSettings, type TeamSettings } from './shared/settings';
import { itermRunner } from './server/itermCli';
import { TeamPlugin } from './server/team/plugin';
import { TeamStore } from './server/team/store';
import { type LaunchDeps, launchMember, launchMemberTool } from './server/team/launch';
import { PermissionPolicy } from './server/team/permissions';
import { TidyCheck } from './server/aoo/tidyCheck';
import { scheduleSweepAfterLoad } from './server/team/sweepAfterLoad';
import { connectDaemonClient } from './server/adopt/connect';
import { createPaseoApi } from '@getpaseo/client';
import { Approvals, permissionTool } from './server/team/approvals';
import { McpSignIn, mcpAuthTool, opencodeCli } from './server/team/mcpSignIn';
import { Identity } from './server/team/identity';
import { agentCardTool, taskTools } from './server/team/taskTools';
import { readAllowedModels } from './server/models';
import { amendTeamTool, approveTeamTool } from './server/team/tools';
import { amendPermissionsTool } from './server/team/amendPermissions';
import { endTeamRpc, endTeamTool, resumeMemberTool, retireMemberTool } from './server/team/retireTools';
import { Retirer } from './server/team/retire';
import { onTurnEnd } from './server/team/turnEnd';
import { Health } from './server/team/health';
import { resetMemberTool } from './server/team/reset';
import type { TaskOrigin } from './server/protocol';
import { IdleCompactor, opencodeAbort, opencodeCompact, opencodeContext, NoteLedger, opencodeInstruction, opencodeRemoveInstruction, resumeNote } from './server/compaction';
import { Metrics, opencodeCompactionUsage, opencodeTokens, ratesFromFile } from './server/metrics';
import { PrStates } from './server/team/prStates';
import { ModelCatalog } from './server/team/modelCatalog';
import { ModelWatch } from './server/team/modelWatch';
import { BridgeWatch } from './server/team/bridgeWatch';
import { watchedBridgeFailure } from './server/team/bridgeLog';
import { TeamNotes, TeamState } from './server/team/teamState';
import { prReviewTool, prVerdictTool } from './server/team/prReview';
import { teamStateTool } from './server/team/teamStateTool';
import { projectUpdateTool } from './server/team/projectTool';
import { readTeamMeta } from './server/team/meta';
import { type Deliver, queueDelivery, TaskService, TaskStore } from './server/tasks';
import { runGates } from './server/gate/prGate';
import { repairAfterLoad, REPAIR_AFTER_LOAD_MS } from './server/reload/repair';
import { aooActive, gateOn } from './server/aoo/legacy';
import { aooJobs } from './server/aoo/jobs';
import { OfflineNotice } from './server/aoo/offline';
import { isPaused } from './server/team/alwaysOn';
import { AooRuntime } from './server/aoo/runtime';
import { watchAoo } from './server/aoo/signal';
import { BudgetGuard, RoutedNoticeBox, ScheduleCatchUp, Teller, tellUserTool } from './server/inbox';
import { WakeState } from './server/tasks/WakeState';
import { CursorStore } from './server/tasks/CursorStore';
import { RemoteHosts, RemoteWatcher, remoteTranscript } from './server/team/remote';
import { withDryRun } from './server/team/dryRun';
import { openPaneRpc, Panes } from './server/team/panes';
import { setApprovalMode, setApprovalRpc } from './server/team/approvalMode';
import { WindowManager } from './server/team/windows';
import { Namer, nameForTask } from './server/team/names';
import { setUpTemplates, templatesDir } from './server/teams/templates';

const NOTE_SWEEP_FIRST_MS = 60_000;
const NOTE_SWEEP_EVERY_MS = 10 * 60_000;
/** The first looks at the models' catalog (the daemon's list is short for a few seconds after a start, and two looks 30 s apart confirm a miss), then every few minutes. */
const MODEL_SCAN_AT_MS = [30_000, 65_000];
const MODEL_SCAN_EVERY_MS = 5 * 60_000;
/** The bridge watch looks 45 s after the load (a reload strips the tools too, and the always-on repair has its own pass) and then every 30 s: a look is a few file reads. */
const BRIDGE_WATCH_FIRST_MS = 45_000;
const BRIDGE_WATCH_EVERY_MS = 30_000;
const MODEL_CONFIRM_AFTER_MS = 35_000;
const LATE_CHARGE_CHECKS_MS = [2 * 60_000, 10 * 60_000];
const STARTUP_SETTLE_MS = 30_000;

const log = (message: string) => console.log(`[agent-teams] ${message}`);

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(teamSettings);
  const defaults: TeamSettings = { templatesFolder: '', itermCli: DEFAULT_ITERM_CLI, wakeOrchestrator: 'idle', impliedApproval: true, hungAfterMinutes: 20, dryRun: false };
  const read = async (): Promise<TeamSettings> => {
    const state = await settings.read();
    if (state.status === 'ready') return state.values;
    log(`settings are invalid (${state.error}); using the defaults`);
    return defaults;
  };
  // The user's allowed-models list, read each time so an edit applies at once; none: every model is allowed.
  const allowedModels = () => readAllowedModels(process.env);
  const folder = async () => templatesDir(process.env, (await read()).templatesFolder);

  const store = new TeamStore();
  const identity = new Identity({ store, log });
  // What waits for an orchestrator that is the user's own session: nothing may start a turn in it while the user types.
  // For an always-on team the ones meant for the user also go to the inbox, with a notification, while no terminal is attached.
  const teller = new Teller({ log });
  const offline = new OfflineNotice({ store, teller, log });
  const notices = new RoutedNoticeBox(id => store.folder(id), { teller, team: id => store.get(id), folder: id => store.folder(id), log });
  let retirer: Retirer;
  let health: Health;
  const modelWatch = new ModelWatch({ store, tasks: { notifyOrchestrator: (paseo, team, text) => tasks.notifyOrchestrator(paseo, team, text) }, catalog: new ModelCatalog(), teller, lift: (teamId, label) => health.liftModel(teamId, label), log });
  let aooEnsure: () => void = () => {};
  let state: TeamState;
  const notes = new TeamNotes(id => store.folder(id));
  const hosts = new RemoteHosts();
  // A prompt for a member on a connected host goes through that host's client.
  const deliver: Deliver = async (paseo, target, text, source) => queueDelivery(await hosts.apiFor(paseo, target.serverId), target, text, source);
  const namer = new Namer({ log });
  const tasks = new TaskService({ store: new TaskStore(id => store.folder(id)), teams: store, identity, notices, deliver, wake: { mode: async () => (await read()).wakeOrchestrator, notify: async ({ agentId, title, body, key }) => { await server.notifications.send({ title, body, key, open: { type: 'agent', agentId } }); } }, wakeState: new WakeState(id => store.folder(id)), cursors: new CursorStore(id => store.folder(id)), log, originOf: async (agentId): Promise<TaskOrigin | undefined> => metrics.originOf(agentId), onSent: event => { nameForTask(namer, event); health.taskSent(event.paseo, event.team.id); state.touch(event.paseo, event.team.id); }, onUnreachable: ({ paseo, team, from, to, taskId, reason }) => { void health.unreachable(paseo, team.id, to, { from, taskId, reason }); }, onCompleted: ({ team, label, message }) => { retirer.noteCompleted(team, label, message); state.touch(undefined, team.id); } });
  const metrics = new Metrics({ store, tasks, identity, tokens: opencodeTokens(), compactionUsage: opencodeCompactionUsage(), rates: ratesFromFile(), log });
  const resumeNotes = new NoteLedger({ folder: id => store.folder(id), remove: opencodeRemoveInstruction(), log });
  // A compaction that did not end complete may go on using the model: its late charges are read again a little later and then once more, without a turn of that session.
  const settleLater = (teamId: string | undefined, status: string | undefined) => {
    if (status === 'completed') return;
    if (!teamId) return;
    for (const ms of LATE_CHARGE_CHECKS_MS) setTimeout(() => void safely('late compaction charges', () => metrics.settleLate(teamId)), ms).unref();
  };
  const compactor = new IdleCompactor({ identity, openTasks: teamId => tasks.store.list(teamId), context: opencodeContext(), compact: opencodeCompact(), abort: opencodeAbort(), record: async (paseo, agent, compaction) => { await metrics.compactionEnded(paseo, agent, compaction); settleLater(compaction.team?.id ?? identity.lookup(agent)?.team.id, compaction.status); }, team: teamId => store.get(teamId), teller, apiOf: (paseo, serverId) => hosts.apiFor(paseo, serverId), requested: (agent, id, pending) => metrics.compactionRequested(agent.id, id, { ...pending, provider: agent.provider }), putInstruction: opencodeInstruction(), ledger: resumeNotes, note: (teamId, label) => { const team = store.get(teamId); if (!team) return undefined; const records = notes.read(teamId); return resumeNote({ team, label, tasks: tasks.store.list(teamId), records: { decisions: records.decisions, followUps: records.followUps, mergeOrder: records.mergeOrder, member: records.members[label] }, folder: store.folder(teamId), now: new Date() }); }, log });
  const mcpSignIn = new McpSignIn({ cli: opencodeCli(), log });
  const approvals = new Approvals({ store, apiOf: (paseo, serverId) => hosts.apiFor(paseo, serverId), log, released: (teamId, label, ids) => permissions.release(teamId, label, ids), serviceStatus: (service, cwd) => mcpSignIn.status(service, cwd) });
  state = new TeamState({ store, tasks, notes, metrics, notices, prStates: new PrStates({ log }), allowedModels, apiOf: (paseo, serverId) => hosts.apiFor(paseo, serverId), pendingPermissions: (paseo, team) => approvals.needsYou(paseo, team), log });
  const touched = (paseo: Parameters<TeamState['touch']>[0], agent: { id?: string; metadata?: unknown }) => { aooEnsure(); const meta = readTeamMeta(agent.metadata as never); if (meta) state.touch(paseo, store.idOf(meta.teamId)); if (agent.id) plugin.onTeamHook({ id: agent.id, metadata: agent.metadata }); };
  const permissions = new PermissionPolicy({ store, identity, notices, templatesDir: folder, log });
  const windows = new WindowManager({ run: itermRunner(async () => (await read()).itermCli), log });
  const watcher = new RemoteWatcher({ store, tasks, hosts, permissions, turns: { began: agent => compactor.turnBegan(agent), ended: agent => compactor.turnEnded(agent) }, onTurnEnd: (paseo, agent) => retirer.onTurnEnd(paseo, agent), log });
  const remote = { hosts, watch: (...args: Parameters<RemoteWatcher['watch']>) => watcher.watch(...args), stop: (agentId: string) => watcher.stop(agentId) };
  const launchDeps: LaunchDeps = { store, tasks, remote, templatesDir: folder, allowedModels, identity, health: { revive: (paseo, team, label) => health.revive(paseo, team, label) } };
  const panes = new Panes({ store, windows, remoteText: async (paseo, _team, member, host) => remoteTranscript(await hosts.apiFor(paseo, member.serverId), member, host), log });
  health = new Health({ modelWatch, noSignOfLifeMs: async () => (await read()).hungAfterMinutes * 60_000, allowedModels, teller, store, tasks, windows, panes, remote, launch: (paseo, team, input, options) => launchMember(paseo, launchDeps, team, input, options), busy: (teamId, label) => retirer.isBusy(teamId, label), restore: (paseo, team, entry, why) => retirer.restore(paseo, team, entry, why), log });
  retirer = new Retirer({ store, tasks, windows, panes, remote, namer, health, notes, resumeNotes, log });
  const dryRun = async () => (await read()).dryRun;
  const plugin = new TeamPlugin({
    store,
    identity,
    windows,
    retirer,
    templatesDir: folder,
    allowedModels,
    memberTools: () => [...taskTools(tasks), tellUserTool(identity, teller, { folder: id => store.folder(id) }), prVerdictTool(identity, { folder: id => store.folder(id) }), prReviewTool(identity, { folder: id => store.folder(id) })].map(tool => withDryRun(tool, dryRun)),
    orchestratorTools: ({ templatesDir: dir }) => [approveTeamTool(store, dir, undefined, identity, async () => (await read()).impliedApproval, allowedModels), amendTeamTool(store, { replace: (paseo, team, label, why, origin, modelChanged) => health.replaceNow(paseo, team, label, why, { strictModel: modelChanged, origin }), verify: async (paseo, team, label) => { const entry = team.members.find(m => m.label === label); return entry ? (await health.inspect(paseo, team.id, entry))?.reason : undefined; }, impliedApproval: async () => (await read()).impliedApproval, allowedModels, modelGone: (paseo, team, label, instead) => modelWatch.gone(paseo, team, label, instead), followUps: teamId => notes.followUps(teamId) }, identity), launchMemberTool(launchDeps), agentCardTool(tasks), teamStateTool(store, state, notes, identity), permissionTool(store, approvals, identity), amendPermissionsTool({ store, notes, log }, identity), mcpAuthTool(store, mcpSignIn, identity), projectUpdateTool(store, identity), retireMemberTool(store, retirer, identity), resumeMemberTool(store, retirer, identity), resetMemberTool(store, { replace: (paseo, team, label, why, origin) => health.replaceNow(paseo, team, label, why, { origin }), tasks, blocker: (team, label) => retirer.worktreeBlockerOf(team, label) }, identity), endTeamTool(store, retirer, undefined, identity)].map(tool => withDryRun(tool, dryRun)),
    log,
  });

  // A session that opened before the tools record existed has none: it is written now, and again on any hook.
  plugin.refreshAllToolsRecords();

  const install = async () => {
    const dir = await folder();
    const { error } = setUpTemplates(dir);
    log(error ? `could not set up the templates in ${dir}: ${error}` : `templates ready in ${dir}`);
  };
  void install();
  const stopWatching = settings.subscribe(() => install());

  const safely = (name: string, run: () => Promise<unknown>) => run().catch(error => log(`${name} failed: ${(error as Error).stack ?? error}`));

  server.addHook('agent.create.before', async ({ request }, { paseo }) => plugin.onCreateBefore(request, paseo));
  server.addHook('agent.open.before', async ({ request }, { paseo }) => plugin.onOpenBefore(request, paseo));
  server.addHook('agent.create.after', async ({ agent }, { paseo, signal }) => {
    await safely('agent.create.after', () => plugin.onCreateAfter(agent, paseo, signal));
    touched(paseo, agent);
  });
  server.addHook('agent.close.after', async ({ agent }, { paseo }) => {
    await safely('agent.close.after', async () => health.onClosed(paseo, agent));
    await safely('agent.close.after', () => plugin.onClosed(agent));
    touched(paseo, agent);
  });
  server.addHook('agent.archive.after', async ({ agent }, { paseo }) => {
    await safely('agent.archive.after', () => plugin.onArchived(agent, paseo));
    touched(paseo, agent);
  });
  server.handle(openPaneRpc, async ({ project, label }, { paseo }) => {
    const team = store.get(store.idOf(project));
    if (!team) throw new Error(`No team ${project}: it has not been started on this machine.`);
    return panes.show(paseo, team, label);
  });
  server.handle(setApprovalRpc, async ({ project, mode }) => setApprovalMode(store, notes, project, mode, { viaRpc: true, log }));
  server.handle(endTeamRpc, async ({ project, confirmAlwaysOn }, { paseo }) => {
    const teamId = store.idOf(project);
    if (!store.get(teamId)) throw new Error(`No team ${project}: it has not been started on this machine.`);
    return retirer.endTeam(paseo, teamId, confirmAlwaysOn ? { confirmAlwaysOn } : {});
  });

  // Requests members raised while this plugin was stopped (a reload) wait for the user: they are decided at the first hook that gives the plugin a client, once per load.
  let sweptPending = false;
  const sweepPending = (paseo: Parameters<PermissionPolicy['sweep']>[0]) => {
    if (sweptPending) return;
    sweptPending = true;
    void safely('pending permissions', () => permissions.sweep(paseo, store.list()));
  };
  // A reload with nothing else going on gives the plugin no hook, so no client: it connects to the daemon itself and decides what waited.
  scheduleSweepAfterLoad({
    connect: async () => {
      const daemon = await connectDaemonClient(process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws');
      return { paseo: createPaseoApi(daemon), close: () => daemon.close() };
    },
    sweep: paseo => permissions.sweep(paseo, store.list()),
    log,
  });
  server.addHook('agent.turn.before', async ({ agent }, { paseo }) => {
    // First, and waited for (the baseline of the agent's tokens is read once): tokens a fast turn makes are not taken for the baseline.
    plugin.onTeamHook(agent);
    compactor.turnBegan(agent);
    health.turnBegan(paseo, agent);
    await safely('metrics', () => metrics.turnStarted(paseo, agent));
    await safely('agent.turn.before', async () => tasks.turnBefore(agent));
    // After a restart of this daemon, an orchestrator with unread task updates is woken again, once any hook gives the plugin a client.
    await safely('wakes', async () => tasks.resumeWakes(paseo));
    // Members on connected hosts are followed again after a restart of this daemon, once any hook gives the plugin a client.
    void safely('remote members', () => watcher.ensure(paseo));
    sweepPending(paseo);
  });
  server.addHook('agent.turn.after', async ({ agent, outcome, turnId }, { paseo }) => {
    sweepPending(paseo);
    await safely('wakes', async () => tasks.resumeWakes(paseo));
    await onTurnEnd({ tasks, metrics, retirer, health, compactor, safely }, paseo, agent, outcome.kind, turnId, outcome.kind === 'failed' ? outcome.error.message : undefined);
    touched(paseo, agent);
  });
  server.addHook('agent.permission.before', async ({ agent, request }, { paseo }) => {
    sweepPending(paseo);
    await safely('agent.permission.before', () => permissions.onPermission(paseo, agent, request));
    touched(paseo, agent);
  });

  // An allow the user gave in Paseo or in the member's own pane, "once" or not, is kept as an allow always.
  server.addHook('agent.permission.after', async ({ agent, requestId, resolution }) => {
    await safely('agent.permission.after', () => permissions.onResolved(agent, requestId, resolution));
  });

  // The always-on support is idle until something always-on exists (a definition installed with `ateam aoo install`, or a team marked
  // with `aoo enable`): then the daily budget guard and, once the PR gate is installed, the gate run on a timer; with none there is no timer.
  // A compaction asked for before this process started and not recorded (the plugin stopped meanwhile) is charged once its session can be read.
  setTimeout(() => { for (const team of store.list()) void safely('late compaction charges', () => metrics.settleLate(team.id)); }, STARTUP_SETTLE_MS).unref();
  const budget = new BudgetGuard({ teller, store, log, settle: teamId => metrics.settleLate(teamId) });
  const catchUp = new ScheduleCatchUp({ store, log, teller });
  const always = { store };
  // The gate wakes the orchestrator for a PR event: it needs a client of its own (no hook is running then), kept open because the wake is a timer that uses it later.
  let gateClient: Promise<{ paseo: ReturnType<typeof createPaseoApi>; close: () => Promise<void> }> | undefined;
  const wakeOrchestrator = async (teamId: string, text: string) => {
    const team = store.get(teamId);
    // Read again here, not when the gate pass began: the budget guard or the user may have paused the team since.
    if (!team || isPaused(team)) return;
    gateClient ??= connectDaemonClient(process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws').then(daemon => ({ paseo: createPaseoApi(daemon), close: () => daemon.close() }));
    try {
      await tasks.notifyOrchestrator((await gateClient).paseo, team, text);
    } catch (error) {
      const failed = gateClient;
      gateClient = undefined;
      void failed?.then(client => client.close()).catch(() => undefined);
      throw error;
    }
  };
  const tidyCheck = new TidyCheck({ store, wake: wakeOrchestrator, log });
  const aoo = new AooRuntime({
    active: () => aooActive(always),
    jobs: aooJobs({
      budget: () => budget.run(),
      offline: () => offline.run(),
      catchUp: () => catchUp.run(),
      gate: async () => { if (gateOn(always)) await runGates({ store, teller, log, wake: wakeOrchestrator }); },
      tidy: () => tidyCheck.run(),
    }),
    onError: (name, error) => log(`${name} failed: ${(error as Error).stack ?? error}`),
  });
  aooEnsure = () => aoo.ensure();
  aoo.ensure(true);
  // A model that leaves the catalog is found by looking, not by a failed turn: a pass soon after the load, a second one 30 s later that confirms a miss, then every few minutes.
  // A model missing from one list is looked for again 35 s later (the confirming look), not at the next five-minute pass.
  const modelScans: Array<ReturnType<typeof setTimeout>> = [];
  const scanModels = (confirming = false): void => void safely('model catalog scan', async () => {
    if (store.list().every(team => team.endedAt)) return;
    const daemon = await connectDaemonClient(process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws');
    try {
      const api = createPaseoApi(daemon);
      await modelWatch.scan(api);
      await modelWatch.scanDirect(api).catch(error => log(`direct-provider scan failed: ${(error as Error).message}`));
    } finally { await daemon.close().catch(() => undefined); }
    if (!confirming && modelWatch.suspected()) modelScans.push(setTimeout(() => scanModels(true), MODEL_CONFIRM_AFTER_MS).unref());
  });
  modelScans.push(...MODEL_SCAN_AT_MS.map(ms => setTimeout(() => scanModels(), ms)));
  const modelScanEvery = setInterval(() => scanModels(), MODEL_SCAN_EVERY_MS);
  for (const timer of modelScans) timer.unref();
  modelScanEvery.unref();

  // An orchestrator whose tools went when Paseo's tool bridge lost its binding is reopened by the plugin, with no model turn and no
  // message from the user; a leftover agent an ended team left on a session a live team holds is archived. A look costs a few file reads
  // unless one of them has something to do.
  const bridgeWatch = new BridgeWatch({ store, failedAt: watchedBridgeFailure(), teller, log });
  const watchBridge = (): void => void safely('bridge watch', async () => {
    let daemon: Awaited<ReturnType<typeof connectDaemonClient>> | undefined;
    let api: ReturnType<typeof createPaseoApi> | undefined;
    const open = async () => {
      daemon ??= await connectDaemonClient(process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws');
      return (api ??= createPaseoApi(daemon));
    };
    try {
      await bridgeWatch.scan(open);
      await bridgeWatch.sweepSuperseded(open);
    } finally { await daemon?.close().catch(() => undefined); }
  });
  const bridgeFirst = setTimeout(watchBridge, BRIDGE_WATCH_FIRST_MS);
  const bridgeEvery = setInterval(watchBridge, BRIDGE_WATCH_EVERY_MS);
  bridgeFirst.unref();
  bridgeEvery.unref();

  // `ateam aoo install|uninstall|enable|disable` run in a terminal, not in this plugin: they leave a signal the plugin is woken by.
  const unwatchAoo = watchAoo(() => aoo.ensure(true));

  // A reload of this plugin strips the team tools from the orchestrators that were open: the always-on ones are reopened without a model turn.
  const loadedAt = Date.now();
  const repair = aooActive(always) ? setTimeout(() => void safely('reopen always-on orchestrators', () => repairAfterLoad({ loadedAt })), REPAIR_AFTER_LOAD_MS) : undefined;
  repair?.unref();

  // A resume note whose removal failed (opencode down at the time) is tried again, for a team that has ended as for one that is running.
  const sweepNotes = () => void safely('resume note sweep', () => resumeNotes.sweep(store.list()));
  const sweepFirst = setTimeout(sweepNotes, NOTE_SWEEP_FIRST_MS);
  const sweepEvery = setInterval(sweepNotes, NOTE_SWEEP_EVERY_MS);
  sweepFirst.unref();
  sweepEvery.unref();

  return () => {
    clearTimeout(sweepFirst);
    clearInterval(sweepEvery);
    for (const timer of modelScans) clearTimeout(timer);
    clearInterval(modelScanEvery);
    clearTimeout(bridgeFirst);
    clearInterval(bridgeEvery);
    if (repair) clearTimeout(repair);
    unwatchAoo();
    aoo.stop();
    stopWatching();
  };
}
