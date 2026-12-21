import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ApprovalMode, Team } from '../../server/model';
import { TeamPlugin } from '../../server/team/plugin';
import { DEFAULT_RULES, decide } from '../../server/team/policy';
import { approvalSetup, needsStrictSetup, teamToolPolicy } from '../../server/team/setup';
import { TEAM_TOOLS } from '../../server/team/policy';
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

// Paseo's OpenCodeProviderOptionsSchema, as shipped in @getpaseo/server 0.21.5 (providers/opencode/options.js): strict, and its
// `permission` object names a fixed set of keys, so a `*` or a `paseo_<tool>` key is refused and the member is not created.
const PermissionAction = z.enum(['ask', 'allow', 'deny']);
const PermissionRule = z.union([PermissionAction, z.record(z.string(), PermissionAction)]);
const PaseoOpenCodeOptions = z.object({
  auto_accept: z.boolean().optional(),
  permission: z.union([PermissionAction, z.object({
    read: PermissionRule.optional(), edit: PermissionRule.optional(), glob: PermissionRule.optional(), grep: PermissionRule.optional(), list: PermissionRule.optional(),
    bash: PermissionRule.optional(), task: PermissionRule.optional(), external_directory: PermissionRule.optional(), todowrite: PermissionAction.optional(),
    question: PermissionAction.optional(), webfetch: PermissionAction.optional(), websearch: PermissionAction.optional(), codesearch: PermissionAction.optional(),
    repo_clone: PermissionRule.optional(), repo_overview: PermissionRule.optional(), lsp: PermissionRule.optional(), doom_loop: PermissionAction.optional(),
    skill: PermissionRule.optional(),
  }).strict()]).optional(),
}).strict();

const INSTALLED = process.env.PASEO_SERVER_DIST ?? '/opt/homebrew/lib/node_modules/@getpaseo/cli/node_modules/@getpaseo/server/dist/server/server/agent/providers/opencode/options.js';

describe('the opencode member settings are what Paseo accepts (T-816)', () => {
  const settings = (existing?: never) => {
    const { providerOptions } = approvalSetup('opencode', {}, false);
    return { providerOptions, toolPolicy: teamToolPolicy('opencode', false, existing) };
  };

  test('the provider options pass Paseo\'s strict schema, and the shape that T-816 first used does not', () => {
    expect(PaseoOpenCodeOptions.safeParse(settings().providerOptions).success).toBe(true);
    expect(PaseoOpenCodeOptions.safeParse({ permission: { '*': 'ask', paseo_task_update: 'allow' }, auto_accept: false }).success).toBe(false);
  });

  test.skipIf(!existsSync(INSTALLED))('against the installed Paseo: the options validate and its rules are `*` ask, then one allow per team tool and nothing else', async () => {
    const paseo = await import(pathToFileURL(INSTALLED).href);
    const { providerOptions, toolPolicy } = settings();
    expect(paseo.OpenCodeProviderOptionsSchema.safeParse(providerOptions).success).toBe(true);
    const rules = paseo.buildOpenCodePermissionRules(providerOptions, toolPolicy) as Array<{ permission: string; pattern: string; action: string }>;
    expect(rules[0]).toEqual({ permission: '*', pattern: '*', action: 'ask' });
    expect(rules.slice(1).every(rule => rule.action === 'allow' && rule.pattern === '*')).toBe(true);
    expect(rules.slice(1).map(rule => rule.permission).sort()).toEqual([...TEAM_TOOLS].map(tool => `paseo_${tool}`).sort());
  });

  test('the pre-approved tools are the team tools the policy already allows for a member, and nothing else', () => {
    const policy = teamToolPolicy('opencode', false)!;
    expect(policy.preapproved.every(ref => ref.kind === 'mcp' && ref.server === 'paseo')).toBe(true);
    expect(policy.preapproved.map(ref => (ref as { tool: string }).tool).sort()).toEqual([...TEAM_TOOLS].sort());
    for (const ref of policy.preapproved) {
      expect(decide({ name: `paseo_${(ref as { tool: string }).tool}`, kind: 'tool' } as never, { provider: 'opencode', policyClass: 'member' }, DEFAULT_RULES)).toMatchObject({ action: 'allow', class: { kind: 'team-tool' } });
    }
    expect((policy as { unmatched?: string }).unmatched).toBeUndefined();
    for (const name of ['slack_slack_post_message', 'atlassian_createJiraIssue', 'iterm-mcp_write_to_terminal', 'spike_whoami']) {
      expect(policy.preapproved.some(ref => ref.kind === 'mcp' && `${ref.server}_${ref.tool}` === name)).toBe(false);
    }
  });

  test('strict, Claude and Codex get none, and an existing policy is kept with the team tools added once', () => {
    expect(teamToolPolicy('opencode', true)).toBeUndefined();
    expect(teamToolPolicy('claude', false)).toBeUndefined();
    expect(teamToolPolicy('codex', false)).toBeUndefined();
    const existing = { preapproved: [{ kind: 'mcp' as const, server: 'docs', tool: 'search' }, { kind: 'mcp' as const, server: 'paseo', tool: 'task_update' }], unmatched: 'deny' as const, denyMessage: 'no' };
    const merged = teamToolPolicy('opencode', false, existing)!;
    expect(merged).toMatchObject({ unmatched: 'deny', denyMessage: 'no' });
    expect(merged.preapproved).toContainEqual({ kind: 'mcp', server: 'docs', tool: 'search' });
    expect(merged.preapproved.filter(ref => ref.kind === 'mcp' && ref.tool === 'task_update')).toHaveLength(1);
    expect(teamToolPolicy('claude', false, existing)).toBe(existing);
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
    paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Big change', directory: '/repo', metadata: { team: { id: 'Big change' } } });
    plugin = new TeamPlugin({
      store, windows: new WindowManager({ run: async () => '', poll: { attempts: 1, intervalMs: 0 }, sleep: async () => {} }),
      templatesDir: async () => join(root, 't'), orchestratorTools: () => [],
    });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const create = (config: object, label = 'coder-1') =>
    plugin.onCreateBefore({ config, workspaceId: 'wks_1', metadata: { team: { id: 'Big change', label } } } as never, paseo.api) as Promise<{ config: any }>;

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

  test('an opencode member gets the team tools pre-approved, in an orchestrator-only team only, and never a directory or a worktree (T-816)', async () => {
    withCharter('orchestrator-only');
    const own = (await create({ provider: 'opencode' })).config;
    expect(own.providerOptions).toEqual({ permission: 'ask', auto_accept: false });
    expect(own.toolPolicy.preapproved.map((ref: { tool: string }) => ref.tool).sort()).toEqual([...TEAM_TOOLS].sort());
    // a member created in another member's worktree, or another team's workspace, is granted nothing for it
    paseo.workspaces.set('wks_other', { id: 'wks_other', name: 'coder-2', directory: '/wt/coder-2', metadata: { team: { id: 'Another team', worktree: { label: 'coder-2', branch: 'feat/y', repo: '/repo' } } } });
    const elsewhere = (await plugin.onCreateBefore({ config: { provider: 'opencode' }, workspaceId: 'wks_other', metadata: { team: { id: 'Big change', label: 'coder-1' } } } as never, paseo.api) as { config: any }).config;
    expect(JSON.stringify(elsewhere)).not.toContain('/wt/coder-2');
    expect(elsewhere.providerOptions).toEqual({ permission: 'ask', auto_accept: false });
    expect(elsewhere.toolPolicy).toEqual(own.toolPolicy);
    withCharter('everywhere');
    expect((await create({ provider: 'opencode' })).config.toolPolicy).toBeUndefined();
    withCharter('orchestrator-only');
    expect((await create({ provider: 'opencode' }, 'orchestrator')).config.toolPolicy).toBeUndefined();
    expect((await create({ provider: 'claude' })).config.toolPolicy).toBeUndefined();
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
