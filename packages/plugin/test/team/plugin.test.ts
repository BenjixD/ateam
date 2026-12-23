import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { defineAgentTool, type PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { TeamPlugin } from '../../server/team/plugin';
import { TeamStore } from '../../server/team/store';
import { approveTeamTool } from '../../server/team/tools';
import { WindowManager, type CliRunner } from '../../server/team/windows';
import { readToolsRecord, TOOLS_FILE } from '../../server/autostart/watchdog';
import { fakePaseo, hookAgent, type FakePaseo } from '../helpers/fakes';

let root: string;
let store: TeamStore;
let paseo: FakePaseo;
let cli: string[][];
let cliFails: boolean;
let paneCount: number;
let plugin: TeamPlugin;
const logs: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-plugin-'));
  store = new TeamStore(join(root, 'teams'));
  paseo = fakePaseo('srv_test');
  paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Big change', directory: '/repo', metadata: { team: { id: 'Big change' } } });
  cli = [];
  cliFails = false;
  paneCount = 0;
  logs.length = 0;
  const run: CliRunner = async args => {
    cli.push(args);
    if (cliFails) throw new Error('iterm-mcp exited 1');
    return args[1] === 'open' ? `PANE-${++paneCount}\n` : '';
  };
  plugin = new TeamPlugin({
    store,
    windows: new WindowManager({ run, poll: { attempts: 3, intervalMs: 0 }, sleep: async () => {} }),
    templatesDir: async () => join(root, 'templates'),
    memberTools: () => [defineAgentTool({ name: 'task_send', description: 'x', input: z.object({}), execute: () => ({ text: '' }) })],
    orchestratorTools: ({ templatesDir }) => [approveTeamTool(store, templatesDir, () => new Date('2026-12-14T10:00:00Z'))],
    log: message => logs.push(message),
    now: () => new Date('2026-12-14T10:00:00Z'),
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const teamMeta = (label: string, extra: object = {}) => ({ team: { id: 'Big change', label, ...extra } });
const member = (id: string, provider: string, label: string, extra: object = {}) => {
  paseo.addAgent(id);
  return hookAgent({ id, provider, metadata: teamMeta(label), ...extra });
};

describe('agent.create.before: agents created in a team workspace join the team', () => {
  const request = (overrides: Record<string, unknown> = {}) => ({ config: { provider: 'opencode/x', title: 'Coder One' } as never, workspaceId: 'wks_1', ...overrides });

  const labelFor = async (overrides: Record<string, unknown>) => {
    const result = (await plugin.onCreateBefore(request(overrides) as never, paseo.api)) as unknown as { metadata: { team: { label: string } } };
    return result.metadata.team.label;
  };

  test('sets metadata.team from the workspace, with a label made from the title', async () => {
    const result = await plugin.onCreateBefore(request() as never, paseo.api);
    expect(result).toMatchObject({ metadata: teamMeta('coder-one') });
  });

  test('without a title the label comes from the provider, and a taken label gets a number', async () => {
    const labels: unknown[] = [];
    for (let n = 0; n < 3; n++) {
      labels.push(await labelFor({ config: { provider: 'claude/sonnet' } }));
    }
    expect(labels).toEqual(['claude', 'claude-2', 'claude-3']);
  });

  test('a label already on the roster is taken, and so is orchestrator', async () => {
    await plugin.onCreateAfter(member('a1', 'claude', 'coder'), paseo.api);
    expect(await labelFor({ config: { provider: 'claude', title: 'coder' } })).toBe('coder-2');
    expect(await labelFor({ config: { provider: 'claude', title: 'orchestrator' } })).toBe('orchestrator-2');
  });

  test('keeps metadata the caller set', async () => {
    const result = await plugin.onCreateBefore(request({ metadata: { 'linear.issue': 'ABC-1' } }) as never, paseo.api);
    expect(result).toMatchObject({ metadata: { 'linear.issue': 'ABC-1', ...teamMeta('coder-one') } });
  });

  test('keeps the metadata.team an agent brings, and leaves a workspace without a team and no workspace alone', async () => {
    expect(await plugin.onCreateBefore(request({ metadata: teamMeta('orchestrator') }) as never, paseo.api)).toMatchObject({ metadata: teamMeta('orchestrator') });
    paseo.workspaces.set('wks_2', { id: 'wks_2', name: 'Other', directory: '/o', metadata: {} });
    expect(await plugin.onCreateBefore(request({ workspaceId: 'wks_2' }) as never, paseo.api)).toBeUndefined();
    expect(await plugin.onCreateBefore(request({ workspaceId: null }) as never, paseo.api)).toBeUndefined();
  });
});

describe('agent.create.before: members run on the team provider, without Paseo\'s agent tools', () => {
  const create = (config: object, metadata: object = {}) => plugin.onCreateBefore({ config, workspaceId: 'wks_1', metadata } as never, paseo.api) as Promise<{ config: { provider: string; model?: string }; metadata: Record<string, unknown> }>;

  test.each([['opencode', 'opencode-team'], ['claude', 'claude-team'], ['codex', 'codex-team']])('a %s agent in the team workspace is created as %s, and the profiles are put in the Paseo config', async (provider, team) => {
    const result = await create({ provider, model: 'm', title: 'a' });
    expect(result.config).toMatchObject({ provider: team, model: 'm' });
    expect(Object.keys(paseo.config.providers)).toEqual(['opencode-team', 'claude-team', 'codex-team']);
  });

  test('the orchestrator, which carries its team metadata already, is moved too', async () => {
    const result = await create({ provider: 'opencode', modeId: 'orchestrator', thinkingOptionId: 'medium', model: 'anthropic/claude-opus-5-5' }, teamMeta('orchestrator'));
    expect(result.config).toEqual({ provider: 'opencode-team', modeId: 'orchestrator', thinkingOptionId: 'medium', model: 'anthropic/claude-opus-5-5', providerOptions: { permission: 'ask', auto_accept: false } });
    expect(result.metadata).toEqual(teamMeta('orchestrator'));
  });

  test('a provider written with its model is moved with the model kept', async () => {
    expect((await create({ provider: 'opencode/anthropic/claude-opus-5-5' })).config.provider).toBe('opencode-team/anthropic/claude-opus-5-5');
  });

  test('the Paseo config is changed once, and never touches the daemon-wide tool settings', async () => {
    await create({ provider: 'claude' });
    await create({ provider: 'codex' });
    expect(paseo.calls.configPatch).toHaveLength(1);
    expect(Object.keys(paseo.calls.configPatch[0] as object)).toEqual(['providers']);
  });

  test('agents created together share one check', async () => {
    await Promise.all([create({ provider: 'claude', title: 'a' }), create({ provider: 'claude', title: 'b' }), create({ provider: 'opencode', title: 'c' })]);
    expect(paseo.calls.configPatch).toHaveLength(1);
  });

  test('a custom provider profile has no team provider: it is left alone and the log says so', async () => {
    const result = await create({ provider: 'my-profile', title: 'a' });
    expect(result.config.provider).toBe('my-profile');
    expect(logs.join('\n')).toContain('my-profile has no team provider');
  });

  test('when the profiles cannot be added the creation fails, instead of making a member with Paseo\'s tools', async () => {
    paseo.config.patchError = new Error('denied');
    await expect(create({ provider: 'claude' })).rejects.toThrow('A-team could not set up its team providers: denied');
    paseo.config.patchError = undefined;
    expect((await create({ provider: 'claude' })).config.provider).toBe('claude-team');
  });

  test('an agent outside any team keeps its provider and the config is not touched', async () => {
    paseo.workspaces.set('wks_2', { id: 'wks_2', name: 'Other', directory: '/o', metadata: {} });
    expect(await plugin.onCreateBefore({ config: { provider: 'claude' }, workspaceId: 'wks_2', metadata: {} } as never, paseo.api)).toBeUndefined();
    expect(paseo.calls.configPatch).toEqual([]);
  });
});

/** A pane the user opened by clicking the member: the plugin opens none itself, so a test that closes one records it first. */
const givePane = (label: string, paneId: string) => store.update('big-change', team => { team.members.find(m => m.label === label)!.paneSessionId = paneId; });

describe('agent.create.after: no pane opens for a member (the user opens one by clicking it in the sidebar)', () => {
  test('the first agent records the team from its workspace', async () => {
    await plugin.onCreateAfter(member('orch-1', 'opencode', 'orchestrator'), paseo.api);
    expect(store.get('big-change')).toMatchObject({ id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_test' });
    expect(readFileSync(store.teamFilePath('big-change'), 'utf8')).toContain('| orchestrator |');
  });

  test('an opencode member is on the roster with no pane: nothing is run, nothing is recorded as a pane', async () => {
    await plugin.onCreateAfter(member('w1', 'opencode', 'coder-1', { cwd: '/repo/a' }), paseo.api);
    expect(cli).toEqual([]);
    expect(store.get('big-change')!.members).toEqual([expect.objectContaining({ label: 'coder-1', serverId: 'srv_test', agentId: 'w1', provider: 'opencode' })]);
    expect(store.get('big-change')!.members[0].paneSessionId).toBeUndefined();
    expect(paseo.agents.get('w1')!.setMetadataCalls).toEqual([]);
  });

  test('G9 C6: the roster keeps the provider string the agent started on (with its model), so a replacement of it can start on the same one', async () => {
    await plugin.onCreateAfter(member('w1', 'opencode/anthropic/claude-sonnet-4-6', 'coder-1'), paseo.api);
    await plugin.onCreateAfter(member('w2', 'opencode', 'coder-2'), paseo.api);
    const roster = store.get('big-change')!.members;
    expect(roster.find(m => m.label === 'coder-1')).toMatchObject({ provider: 'opencode', launchedAs: 'opencode/anthropic/claude-sonnet-4-6' });
    expect(roster.find(m => m.label === 'coder-2')!.launchedAs).toBeUndefined();
  });

  test('an agent on the team provider counts as its base provider in the roster', async () => {
    await plugin.onCreateAfter(member('w1', 'opencode-team', 'coder-1'), paseo.api);
    await plugin.onCreateAfter(member('w2', 'claude-team', 'helper'), paseo.api);
    expect(cli).toEqual([]);
    expect(store.get('big-change')!.members.map(m => [m.label, m.provider])).toEqual([['coder-1', 'opencode'], ['helper', 'claude']]);
  });

  test('a provider id with a model (opencode/anthropic/...) counts as opencode, and gets no pane', async () => {
    await plugin.onCreateAfter(member('w1', 'opencode/anthropic/claude-opus-5-5', 'coder-1'), paseo.api);
    expect(cli).toEqual([]);
    expect(store.get('big-change')!.members[0].provider).toBe('opencode');
  });

  test('a spawned team\'s orchestrator joins the roster and no pane opens for it either (the user asks for one: `team pane`)', async () => {
    await plugin.onCreateAfter(member('o1', 'opencode/anthropic/claude-opus-5-5', 'orchestrator', { cwd: '/repo' }), paseo.api);
    expect(cli).toEqual([]);
    expect(store.get('big-change')!.members).toEqual([expect.objectContaining({ label: 'orchestrator', agentId: 'o1' })]);
    expect(store.get('big-change')!.members[0].paneSessionId).toBeUndefined();
  });

  test('an adopted team never gets an orchestrator pane, whatever agent claims it', async () => {
    store.save({
      id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_test', createdAt: 'now',
      orchestrator: { sessionId: 'ses_user', agentId: 'o1', serverId: 'srv_test', adoptedAt: 'now', boundarySeq: 0 },
      members: [{ label: 'orchestrator', serverId: 'srv_test', agentId: 'o1', provider: 'opencode', addedAt: 'now' }],
    });
    await plugin.onCreateAfter(member('o1', 'opencode', 'orchestrator'), paseo.api);
    await plugin.onCreateAfter(member('o2', 'opencode', 'orchestrator'), paseo.api);
    expect(cli).toEqual([]);
    expect(store.get('big-change')!.members.find(m => m.label === 'orchestrator')!.paneSessionId).toBeUndefined();
  });

  test.each(['claude', 'codex'])('a %s member is on the roster and gets no pane', async provider => {
    await plugin.onCreateAfter(member('w2', provider, 'helper'), paseo.api);
    expect(cli).toEqual([]);
    expect(store.get('big-change')!.members).toEqual([expect.objectContaining({ label: 'helper', provider, agentId: 'w2' })]);
    expect(store.get('big-change')!.members[0].paneSessionId).toBeUndefined();
    expect(paseo.agents.get('w2')!.setMetadataCalls).toEqual([]);
  });

  test('agents that are not on a team, and background agents, are ignored', async () => {
    paseo.addAgent('x1');
    await plugin.onCreateAfter(hookAgent({ id: 'x1' }), paseo.api);
    await plugin.onCreateAfter(member('x2', 'opencode', 'helper', { background: true }), paseo.api);
    expect(cli).toEqual([]);
    expect(store.list()).toEqual([]);
  });

  test('the same agent seen twice is one member; a team started again replaces its orchestrator', async () => {
    const first = member('o1', 'opencode', 'orchestrator');
    await plugin.onCreateAfter(first, paseo.api);
    await plugin.onCreateAfter(first, paseo.api);
    expect(store.get('big-change')!.members).toHaveLength(1);
    await plugin.onCreateAfter(member('o2', 'opencode', 'orchestrator'), paseo.api);
    expect(store.get('big-change')!.members).toEqual([expect.objectContaining({ label: 'orchestrator', agentId: 'o2' })]);
  });

  test('with a charter, a member it lists becomes active with its agent and no pane', async () => {
    await plugin.onCreateAfter(member('o1', 'opencode', 'orchestrator'), paseo.api);
    const template = parseTemplate(readFileSync(join(__dirname, '../../templates/solo-review.md'), 'utf8')).template!;
    store.update('big-change', team => { team.charter = buildCharter(template); });
    await plugin.onCreateAfter(member('c1', 'opencode', 'coder'), paseo.api);
    const coder = store.get('big-change')!.charter!.members.find(m => m.label === 'coder')!;
    expect(coder).toMatchObject({ state: 'active', serverId: 'srv_test', agentId: 'c1' });
    expect(coder.paneSessionId).toBeUndefined();
    expect(store.get('big-change')!.charter!.members.map(m => m.label)).not.toContain('orchestrator');
  });
});

describe('agent.create.after: a member in its own worktree', () => {
  const worktreeWorkspace = () => paseo.workspaces.set('wks_wt', {
    id: 'wks_wt', name: 'coder-1', directory: '/wt/coder-1',
    metadata: { team: { id: 'Big change', worktree: { label: 'coder-1', branch: 'feat/coder-1', repo: '/repo' } } },
  });

  test('the worktree its workspace says it was made for is on the roster, and no pane opens', async () => {
    worktreeWorkspace();
    await plugin.onCreateAfter(member('orch-1', 'claude', 'orchestrator'), paseo.api);
    await plugin.onCreateAfter(member('w1', 'opencode', 'coder-1', { workspaceId: 'wks_wt', cwd: '/wt/coder-1' }), paseo.api);
    expect(store.get('big-change')!.members[1].worktree).toEqual({ path: '/wt/coder-1', branch: 'feat/coder-1', repo: '/repo', workspaceId: 'wks_wt' });
    expect(cli).toEqual([]);
  });

  test('a member in the team workspace has no worktree; one in a workspace that is not a worktree neither', async () => {
    await plugin.onCreateAfter(member('w1', 'claude', 'coder-1'), paseo.api);
    expect(store.get('big-change')!.members[0].worktree).toBeUndefined();
    paseo.workspaces.set('wks_other', { id: 'wks_other', name: 'x', directory: '/x', metadata: {} });
    await plugin.onCreateAfter(member('w2', 'claude', 'coder-2', { workspaceId: 'wks_other' }), paseo.api);
    expect(store.get('big-change')!.members.find(m => m.label === 'coder-2')!.worktree).toBeUndefined();
  });
});

describe('agent.archive.after: archived by hand', () => {
  test('the retirer is asked about the member, and then its pane closes', async () => {
    const calls: string[] = [];
    const withRetirer = new TeamPlugin({
      store, windows: new WindowManager({ run: async args => { calls.push(args.join(' ')); return args[1] === 'open' ? 'PANE-1\n' : ''; }, poll: { attempts: 3, intervalMs: 0 }, sleep: async () => {} }),
      templatesDir: async () => join(root, 'templates'), memberTools: () => [], orchestratorTools: () => [],
      retirer: { onArchived: async (_paseo, agent) => { calls.push(`retirer ${agent.id}`); } },
      now: () => new Date('2026-12-14T10:00:00Z'),
    });
    const agent = member('w1', 'opencode', 'coder-1');
    await withRetirer.onCreateAfter(agent, paseo.api);
    givePane('coder-1', 'PANE-1');
    calls.length = 0;
    await withRetirer.onArchived(agent, paseo.api);
    expect(calls).toEqual(['retirer w1', 'pane close PANE-1']);
  });

  test('the pane still closes when the retirer fails', async () => {
    const withRetirer = new TeamPlugin({
      store, windows: new WindowManager({ run: async args => { cli.push(args); return args[1] === 'open' ? 'PANE-1\n' : ''; }, poll: { attempts: 3, intervalMs: 0 }, sleep: async () => {} }),
      templatesDir: async () => join(root, 'templates'), memberTools: () => [], orchestratorTools: () => [],
      retirer: { onArchived: async () => { throw new Error('boom'); } },
    });
    const agent = member('w1', 'opencode', 'coder-1');
    await withRetirer.onCreateAfter(agent, paseo.api);
    givePane('coder-1', 'PANE-1');
    cli.length = 0;
    await expect(withRetirer.onArchived(agent, paseo.api)).rejects.toThrow('boom');
    expect(cli).toEqual([['pane', 'close', 'PANE-1']]);
  });
});

describe('agent.close.after and agent.archive.after: the pane closes', () => {
  test('closing runs `pane close <id>` once and clears the pane id; a repeat does nothing', async () => {
    const agent = member('w1', 'opencode', 'coder-1');
    await plugin.onCreateAfter(agent, paseo.api);
    givePane('coder-1', 'PANE-1');
    cli.length = 0;
    await plugin.onClosed(agent);
    expect(cli).toEqual([['pane', 'close', 'PANE-1']]);
    expect(store.get('big-change')!.members[0].paneSessionId).toBeUndefined();
    await plugin.onClosed(agent);
    expect(cli).toHaveLength(1);
  });

  test('close and archive firing together close the pane once', async () => {
    const agent = member('w1', 'opencode', 'coder-1');
    await plugin.onCreateAfter(agent, paseo.api);
    givePane('coder-1', 'PANE-1');
    cli.length = 0;
    await Promise.all([plugin.onClosed(agent), plugin.onClosed(agent)]);
    expect(cli).toEqual([['pane', 'close', 'PANE-1']]);
  });

  test('falls back to the pane id in the agent\'s metadata when the roster has none', async () => {
    await plugin.onClosed(hookAgent({ id: 'w9', metadata: teamMeta('coder-9', { paneSessionId: 'PANE-77' }) }));
    expect(cli).toEqual([['pane', 'close', 'PANE-77']]);
  });

  test('a claude member and a non-member close nothing', async () => {
    const agent = member('w2', 'claude', 'helper');
    await plugin.onCreateAfter(agent, paseo.api);
    await plugin.onClosed(agent);
    await plugin.onClosed(hookAgent({ id: 'x' }));
    expect(cli).toEqual([]);
  });

  test('a CLI failure is logged and the pane id is kept so a retry can close it', async () => {
    const agent = member('w1', 'opencode', 'coder-1');
    await plugin.onCreateAfter(agent, paseo.api);
    givePane('coder-1', 'PANE-1');
    cliFails = true;
    await plugin.onClosed(agent);
    expect(logs.join('\n')).toContain('could not close pane PANE-1');
    expect(store.get('big-change')!.members[0].paneSessionId).toBe('PANE-1');
  });

  test('closing one member leaves the others\' panes', async () => {
    const one = member('w1', 'opencode', 'coder-1');
    const two = member('w2', 'opencode', 'coder-2');
    await plugin.onCreateAfter(one, paseo.api);
    await plugin.onCreateAfter(two, paseo.api);
    givePane('coder-1', 'PANE-1');
    givePane('coder-2', 'PANE-2');
    cli.length = 0;
    await plugin.onClosed(one);
    expect(cli).toEqual([['pane', 'close', 'PANE-1']]);
    expect(store.get('big-change')!.members.find(m => m.label === 'coder-2')!.paneSessionId).toBe('PANE-2');
  });
});

describe('agent.open.before: the team in the prompt', () => {
  const openRequest = (overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest => ({
    agentId: 'w1', workspaceId: 'wks_1', provider: 'opencode', cwd: '/repo', reason: 'create', purpose: 'interactive', title: null,
    background: false, labels: {}, metadata: teamMeta('coder-1'), appendSystemPrompt: ['existing'], tools: [], env: {}, mcpServers: {}, ...overrides,
  });
  const solo = () => parseTemplate(readFileSync(join(__dirname, '../../templates/solo-review.md'), 'utf8')).template!;

  test('a member gets its place, the TEAM.md path and the rule for workers, after what was already there', async () => {
    const out = await plugin.onOpenBefore(openRequest(), paseo.api);
    expect(out.appendSystemPrompt![0]).toBe('existing');
    expect(out.appendSystemPrompt).toHaveLength(2);
    const text = out.appendSystemPrompt![1];
    expect(text).toContain('You are coder-1 on the team "Big change"');
    expect(text).toContain(store.teamFilePath('big-change'));
    expect(text).toContain('You don\'t hand work to other agents');
    expect(out.tools.map(t => t.name)).toEqual(['task_send']);
  });

  test('with a charter: its rules, the member\'s role and brief, and who it may message', async () => {
    await plugin.onCreateAfter(member('o1', 'opencode', 'orchestrator'), paseo.api);
    store.update('big-change', team => { team.charter = buildCharter(solo()); });
    const out = await plugin.onOpenBefore(openRequest({ metadata: teamMeta('reviewer') }), paseo.api);
    const text = out.appendSystemPrompt!.at(-1)!;
    expect(text).toMatch(/You are reviewer on the team "Big change": /);
    expect(text).toContain('## Charter');
    expect(text).toContain('Template: solo-review');
    expect(text).toContain('You may message directly: orchestrator, coder.');
  });

  test('the orchestrator gets approve_team and the templates folder; a worker gets only the member tools', async () => {
    const out = await plugin.onOpenBefore(openRequest({ metadata: teamMeta('orchestrator') }), paseo.api);
    expect(out.tools.map(t => t.name)).toEqual(['task_send', 'approve_team']);
    expect(out.appendSystemPrompt!.at(-1)).toContain(join(root, 'templates'));
    expect(out.appendSystemPrompt!.at(-1)).toContain('call approve_team');
  });

  test('the orchestrator is told to put the team to the user and what to do with a [permission] prompt', async () => {
    const text = (await plugin.onOpenBefore(openRequest({ metadata: teamMeta('orchestrator') }), paseo.api)).appendSystemPrompt!.at(-1)!;
    expect(text).toContain('propose one to the user in the conversation');
    expect(text).toContain('already names the team');
    expect(text).toContain('The plugin refuses when neither happened');
    expect(text).toContain('"[permission]"');
  });

  test('a member is told outside posts and merges follow the Permissions; the communicator that it posts where the charter allows', async () => {
    await plugin.onCreateAfter(member('c1', 'opencode', 'coder'), paseo.api);
    store.update('big-change', team => { team.charter = buildCharter(parseTemplate(readFileSync(join(__dirname, '../../templates/full-team.md'), 'utf8')).template!); });
    const coder = (await plugin.onOpenBefore(openRequest({ metadata: teamMeta('coder-1') }), paseo.api)).appendSystemPrompt!.at(-1)!;
    expect(coder).toContain("follow the team's Permissions");
    expect(coder).not.toContain('only the communicator does it');
    const communicator = (await plugin.onOpenBefore(openRequest({ metadata: teamMeta('communicator') }), paseo.api)).appendSystemPrompt!.at(-1)!;
    expect(communicator).toContain('follows the team\'s Permissions');
  });

  test('once there is a charter the orchestrator is told to keep within it', async () => {
    await plugin.onCreateAfter(member('o1', 'opencode', 'orchestrator'), paseo.api);
    store.update('big-change', team => { team.charter = buildCharter(solo()); });
    const out = await plugin.onOpenBefore(openRequest({ agentId: 'o1', metadata: teamMeta('orchestrator') }), paseo.api);
    expect(out.appendSystemPrompt!.at(-1)).toContain('approved the charter "solo-review"');
  });

  test('a reopened agent has the current charter, since the text is not saved on it', async () => {
    await plugin.onCreateAfter(member('c1', 'opencode', 'coder'), paseo.api);
    expect((await plugin.onOpenBefore(openRequest({ agentId: 'c1', metadata: teamMeta('coder') }), paseo.api)).appendSystemPrompt!.at(-1)).not.toContain('## Charter');
    store.update('big-change', team => { team.charter = buildCharter(solo()); });
    expect((await plugin.onOpenBefore(openRequest({ agentId: 'c1', metadata: teamMeta('coder'), reason: 'resume' }), paseo.api)).appendSystemPrompt!.at(-1)).toContain('## Charter');
  });

  test('G19 C3: the charter brief in a local member\'s system prompt has its placeholders filled in', async () => {
    await plugin.onCreateAfter(member('c1', 'opencode', 'coder'), paseo.api);
    store.update('big-change', team => { team.charter = buildCharter(solo()); team.charter!.members.find(m => m.label === 'coder')!.context = 'Put the result in {{label}}.md for {{teamName}}; keep {{unknown}}.'; });
    const text = (await plugin.onOpenBefore(openRequest({ agentId: 'c1', metadata: teamMeta('coder') }), paseo.api)).appendSystemPrompt!.at(-1)!;
    expect(text).toContain('Put the result in coder.md for Big change; keep {{unknown}}.');
  });

  test('G19 C3: tell_user only on an always-on team; pr_verdict and pr_review only to a charter reviewer of an always-on team whose PR gate watches a repository (T-1348)', async () => {
    const tool = (name: string) => defineAgentTool({ name, description: 'x', input: z.object({}), execute: () => ({ text: '' }) });
    const all = new TeamPlugin({
      store, windows: new WindowManager({ run: async () => '', poll: { attempts: 1, intervalMs: 0 }, sleep: async () => {} }),
      templatesDir: async () => join(root, 'templates'), memberTools: () => ['task_send', 'tell_user', 'pr_verdict', 'pr_review'].map(tool), orchestratorTools: () => [tool('approve_team')],
    });
    await all.onCreateAfter(member('c1', 'opencode', 'coder'), paseo.api);
    const open = async (label: string, agentId = 'c1') => all.onOpenBefore(openRequest({ agentId, metadata: teamMeta(label) }), paseo.api);
    const names = async (label: string) => (await open(label)).tools.map(t => t.name);
    const prompt = async (label: string) => (await open(label)).appendSystemPrompt!.at(-1)!;
    expect(await names('coder')).toEqual(['task_send', 'tell_user']);
    store.update('big-change', team => { team.charter = buildCharter(solo()); });
    expect(await names('coder')).toEqual(['task_send']);
    expect(await names('reviewer')).toEqual(['task_send']);
    store.update('big-change', team => { team.alwaysOn = { dailyBudget: 5, budgetCounts: 'autonomous' } as never; });
    expect(await names('coder')).toEqual(['task_send', 'tell_user']);
    expect(await names('reviewer')).toEqual(['task_send', 'tell_user']);
    expect(await prompt('reviewer')).not.toContain('pr_review');
    writeFileSync(join(store.folder('big-change'), 'gate.json'), JSON.stringify({ repos: [] }));
    expect(await names('reviewer')).toEqual(['task_send', 'tell_user']);
    writeFileSync(join(store.folder('big-change'), 'gate.json'), JSON.stringify({ repos: ['acme/mono'] }));
    expect(await names('reviewer')).toEqual(['task_send', 'tell_user', 'pr_verdict', 'pr_review']);
    expect(await names('coder')).toEqual(['task_send', 'tell_user']);
    expect(await prompt('reviewer')).toContain('pr_review');
    expect(await prompt('coder')).not.toContain('pr_review');
    await all.onCreateAfter(member('o1', 'opencode', 'orchestrator'), paseo.api);
    expect((await open('orchestrator', 'o1')).tools.map(t => t.name)).toEqual(['task_send', 'tell_user', 'approve_team']);
  });

  test('agents that are not on a team, and background agents, are untouched', async () => {
    const plain = openRequest({ metadata: {} });
    expect(await plugin.onOpenBefore(plain, paseo.api)).toBe(plain);
    const background = openRequest({ background: true });
    expect(await plugin.onOpenBefore(background, paseo.api)).toBe(background);
  });
});

describe('the team a first agent makes (ensureTeam)', () => {
  const ensure = () => (plugin as unknown as { ensureTeam(p: unknown, w: unknown, m: unknown): Promise<{ id: string; name: string }> }).ensureTeam(paseo.api, { workspaceId: 'wks_1', cwd: '/repo' }, { teamId: 'Big change', label: 'orchestrator' });

  test('is written under the team lock, and a team another hook made meanwhile is kept, not replaced', async () => {
    const other = new TeamStore(join(root, 'teams'));
    const made = await ensure();
    expect(store.get(made.id)).toMatchObject({ name: 'Big change' });
    other.update(made.id, t => { t.description = 'kept'; });
    expect((await ensure()).id).toBe(made.id);
    expect(store.get(made.id)!.description).toBe('kept');
  });

  test('stops at a lock another process holds, and makes nothing', async () => {
    const id = store.idOf('Big change');
    mkdirSync(store.folder(id), { recursive: true });
    writeFileSync(join(store.folder(id), 'update.lock'), JSON.stringify({ pid: process.ppid, at: Date.now() }));
    plugin = new TeamPlugin({ ...(plugin as unknown as { deps: ConstructorParameters<typeof TeamPlugin>[0] }).deps, store: new TeamStore(join(root, 'teams'), undefined, { lockWaitMs: 20, sleep: () => undefined }) });
    await expect(ensure()).rejects.toThrow('is being changed by something else');
    expect(store.get(id)).toBeUndefined();
  });
});

describe('the orchestrator tools record outside a session open (a session that opened before the record existed)', () => {
  const orchestratorMeta = { team: { id: 'Big change', label: 'orchestrator' } };
  const folder = () => store.folder('big-change');
  beforeEach(async () => {
    await plugin.onCreateAfter(member('o1', 'opencode', 'orchestrator'), paseo.api);
  });

  test('plugin load writes the record for a live team that has none', () => {
    expect(readToolsRecord(folder())).toBeUndefined();
    plugin.refreshAllToolsRecords();
    expect(readToolsRecord(folder())).toMatchObject({ agentId: 'o1', tools: ['task_send', 'approve_team'] });
  });

  test('a hook of the orchestrator writes it, a hook of another member or an ended team does not', () => {
    plugin.onTeamHook({ id: 'w9', metadata: { team: { id: 'Big change', label: 'coder-1' } } });
    expect(readToolsRecord(folder())).toBeUndefined();
    plugin.onTeamHook({ id: 'o1', metadata: orchestratorMeta });
    expect(readToolsRecord(folder())?.agentId).toBe('o1');
    rmSync(join(folder(), TOOLS_FILE));
    store.update('big-change', team => { team.endedAt = '2026-12-14T10:00:00.000Z'; });
    plugin.refreshAllToolsRecords();
    expect(readToolsRecord(folder())).toBeUndefined();
  });

  test('an equal record is left alone (its time stays the last open); a record with other tools is corrected', () => {
    writeFileSync(join(folder(), TOOLS_FILE), JSON.stringify({ agentId: 'o1', at: '2026-01-01T00:00:00.000Z', tools: ['approve_team', 'task_send'] }));
    plugin.onTeamHook({ id: 'o1', metadata: orchestratorMeta });
    expect(readToolsRecord(folder())?.at).toBe('2026-01-01T00:00:00.000Z');
    writeFileSync(join(folder(), TOOLS_FILE), JSON.stringify({ agentId: 'o1', at: '2026-01-01T00:00:00.000Z', tools: ['read'] }));
    plugin.onTeamHook({ id: 'o1', metadata: orchestratorMeta });
    expect(readToolsRecord(folder())).toMatchObject({ at: '2026-12-14T10:00:00.000Z', tools: ['task_send', 'approve_team'] });
  });
});
