import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ApprovalMode, Team } from '../../server/projects';
import { TeamPlugin } from '../../server/team/plugin';
import { approvalSetup, needsStrictSetup } from '../../server/team/setup';
import { TeamStore } from '../../server/team/store';
import { WindowManager } from '../../server/team/windows';
import { charter, member } from '../helpers/tasks';
import { fakePaseo, type FakePaseo } from '../helpers/fakes';

describe('approvalSetup: what each provider needs so that the policy sees the requests', () => {
  test('opencode asks about everything (it cannot name MCP tools), and auto_accept is switched off', () => {
    expect(approvalSetup('opencode', { modeId: 'build', providerOptions: { permission: 'allow', auto_accept: true } }, false))
      .toEqual({ modeId: 'build', providerOptions: { permission: 'ask', auto_accept: false } });
  });

  test('Claude: default mode, with ask rules that win over the user\'s own allow rules for MCP tools and gh', () => {
    const setup = approvalSetup('claude', { providerOptions: { allowedTools: ['mcp__slack__post', 'Bash(gh pr comment:*)', 'Read'], settings: { permissions: { ask: ['Bash(rm *)'], allow: ['Edit'] } } } }, false);
    expect(setup.modeId).toBe('default');
    expect(setup.providerOptions).toMatchObject({ allowedTools: ['Read'], settings: { permissions: { allow: ['Edit'] } } });
    expect((setup.providerOptions.settings as any).permissions.ask).toEqual(expect.arrayContaining(['Bash(rm *)', 'mcp__*', 'Bash(gh *)']));
  });

  test('Claude: bypassPermissions and auto answer for themselves, so they are refused; acceptEdits only unless the team asks everywhere', () => {
    for (const mode of ['bypassPermissions', 'auto', 'dontAsk']) {
      expect(() => approvalSetup('claude', { modeId: mode }, false)).toThrow(/refused on a team/);
    }
    expect(approvalSetup('claude', { modeId: 'acceptEdits' }, false).modeId).toBe('acceptEdits');
    expect(() => approvalSetup('claude', { modeId: 'acceptEdits' }, true)).toThrow(/refused on a team/);
    expect(approvalSetup('claude', { modeId: 'plan' }, true).modeId).toBe('plan');
  });

  test('Claude: a sandbox that runs Bash without asking is switched off', () => {
    const setup = approvalSetup('claude', { providerOptions: { sandbox: { enabled: true, autoAllowBashIfSandboxed: true } } }, false);
    expect(setup.providerOptions.sandbox).toEqual({ enabled: true, autoAllowBashIfSandboxed: false });
  });

  test('Codex: auto mode; the read-only sandbox (so every write asks) only when strict', () => {
    expect(approvalSetup('codex', {}, false)).toEqual({ modeId: 'auto', providerOptions: {} });
    expect(approvalSetup('codex', {}, true)).toEqual({ modeId: 'auto', providerOptions: { sandbox_mode: 'read-only' } });
  });

  test('Codex: a mode, a policy or a sandbox that never asks is refused', () => {
    expect(() => approvalSetup('codex', { modeId: 'full-access' }, false)).toThrow(/refused on a team/);
    expect(() => approvalSetup('codex', { modeId: 'auto-review' }, false)).toThrow(/refused on a team/);
    expect(() => approvalSetup('codex', { providerOptions: { approval_policy: 'never' } }, false)).toThrow(/never ask/);
    expect(() => approvalSetup('codex', { providerOptions: { sandbox_mode: 'danger-full-access' } }, false)).toThrow(/danger-full-access/);
  });

  test('the orchestrator is always strict (its team has no charter when it starts); the others only under everywhere', () => {
    expect(needsStrictSetup(true, undefined)).toBe(true);
    expect(needsStrictSetup(true, 'approve-all')).toBe(true);
    expect(needsStrictSetup(false, undefined)).toBe(false);
    expect(needsStrictSetup(false, 'orchestrator-only')).toBe(false);
    expect(needsStrictSetup(false, 'everywhere')).toBe(true);
  });
});

describe('agent.create.before applies the setup, and fails closed', () => {
  let root: string;
  let store: TeamStore;
  let paseo: FakePaseo;
  let plugin: TeamPlugin;

  const base = (extra: Partial<Team> = {}): Team => ({
    id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_test', createdAt: 'now', members: [], ...extra,
  });
  const withCharter = (approval: ApprovalMode) => store.save(base({ charter: { ...charter([member('coder-1'), member('comm', { kind: 'communicator' })]), approval } }));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-setup-'));
    store = new TeamStore(join(root, 'teams'));
    paseo = fakePaseo('srv_test');
    paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Big change', directory: '/repo', metadata: { team: { project: 'Big change' } } });
    plugin = new TeamPlugin({
      store, windows: new WindowManager({ run: async () => '', poll: { attempts: 1, intervalMs: 0 }, sleep: async () => {} }),
      settings: async () => ({ templatesFolder: '', openPanes: false }), templatesDir: async () => join(root, 't'), orchestratorTools: () => [],
    });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const create = (config: object, label = 'coder-1') =>
    plugin.onCreateBefore({ config, workspaceId: 'wks_1', metadata: { team: { project: 'Big change', label } } } as never, paseo.api) as Promise<{ config: any }>;

  test.each([
    ['opencode', { permission: 'ask', auto_accept: false }, undefined],
    ['claude', { settings: { permissions: { ask: expect.arrayContaining(['mcp__*']) } } }, 'default'],
    ['codex', {}, 'auto'],
  ])('a %s member of an orchestrator-only team gets its provider settings', async (provider, options, mode) => {
    withCharter('orchestrator-only');
    const { config } = await create({ provider, title: 'coder-1' });
    expect(config.provider).toBe(`${provider}-team`);
    expect(config.providerOptions).toEqual(options);
    expect(config.modeId).toBe(mode);
  });

  test('an everywhere team puts Codex members in the read-only sandbox, and refuses Claude\'s acceptEdits', async () => {
    withCharter('everywhere');
    expect((await create({ provider: 'codex' })).config.providerOptions).toEqual({ sandbox_mode: 'read-only' });
    await expect(create({ provider: 'claude', modeId: 'acceptEdits' })).rejects.toThrow('agent-teams did not start coder-1: Claude mode "acceptEdits" is refused');
  });

  test('a member that cannot be made to ask is not started, in every approval mode', async () => {
    for (const approval of ['approve-all', 'orchestrator-only', 'everywhere'] as const) {
      withCharter(approval);
      await expect(create({ provider: 'claude', modeId: 'bypassPermissions' })).rejects.toThrow(/did not start coder-1/);
      await expect(create({ provider: 'codex', modeId: 'full-access' })).rejects.toThrow(/did not start coder-1/);
    }
  });

  test('the orchestrator is created strict, before there is a charter', async () => {
    store.save(base());
    const { config } = await create({ provider: 'codex' }, 'orchestrator');
    expect(config.providerOptions).toEqual({ sandbox_mode: 'read-only' });
    await expect(create({ provider: 'claude', modeId: 'acceptEdits' }, 'orchestrator')).rejects.toThrow(/did not start orchestrator/);
  });

  test('a team without a charter is set up like orchestrator-only', async () => {
    const { config } = await create({ provider: 'codex' });
    expect(config.providerOptions).toEqual({});
  });
});
