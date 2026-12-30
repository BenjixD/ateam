import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAoo, type AooContext } from '../../server/aoo/command';
import { allowedModelsFile, listId, membersRefusal, modelRefusal, offList, providerRefusal, readAllowedModels, writeAllowedModels } from '../../server/models';
import { runModels } from '../../server/models/command';
import { buildCharter } from '../../server/teams';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { parseTemplate } from '../../server/teams/format';
import { launchMember } from '../../server/team/launch';
import { buildTeamPrompt } from '../../server/team/prompt';
import { startTeam } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { amendTeamTool, approveTeamTool } from '../../server/team/tools';
import type { Team } from '../../server/model';
import { fakePaseo, hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

const USER_LIST = [
  { id: 'anthropic/claude-opus-5-5', hint: 'hard work' },
  { id: 'anthropic/claude-sonnet-5-5', hint: 'general work' },
  { id: 'anthropic/claude-haiku-5-5', hint: 'light work' },
  { id: 'openrouter/openai/gpt-6.2-sol' },
  { id: 'openrouter/anthropic/claude-sonnet-5.5' },
  { id: 'openrouter/anthropic/claude-haiku-5.5' },
];
const OFF = 'anthropic/claude-sonnet-4-6';

let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-models-'));
  env = { XDG_CONFIG_HOME: join(root, 'cfg'), AGENT_TEAMS_HOME: join(root, 'ah') };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const listed = () => { writeAllowedModels({ models: USER_LIST }, env); return readAllowedModels(env); };

describe('the allowed-models file and `agent-teams models`', () => {
  test('no file: no list, and every model is allowed', () => {
    expect(readAllowedModels(env)).toEqual({ models: [] });
    expect(existsSync(allowedModelsFile(env))).toBe(false);
    expect(modelRefusal(OFF, readAllowedModels(env))).toBeUndefined();
    expect(runModels('list', undefined, {}, env).out).toContain('every model is allowed');
  });

  test('add, list and remove edit ~/.config/agent-teams/models.json; ids may be plain strings by hand', () => {
    expect(allowedModelsFile(env)).toBe(join(root, 'cfg', 'agent-teams', 'models.json'));
    expect(runModels('add', 'anthropic/claude-opus-5-5', { hint: 'hard work' }, env).code).toBe(0);
    expect(runModels('add', 'anthropic/claude-haiku-5-5', {}, env).code).toBe(0);
    expect(runModels('list', undefined, {}, env).out).toMatch(/anthropic\/claude-opus-5-5: hard work\n\s+anthropic\/claude-haiku-5-5\n/);
    expect(JSON.parse(readFileSync(allowedModelsFile(env), 'utf8'))).toEqual({ models: [{ id: 'anthropic/claude-opus-5-5', hint: 'hard work' }, { id: 'anthropic/claude-haiku-5-5' }] });
    expect(runModels('remove', 'nope', {}, env)).toMatchObject({ code: 1, err: expect.stringContaining('not on the list') });
    expect(runModels('remove', 'anthropic/claude-haiku-5-5', {}, env).out).toContain('Removed');
    writeFileSync(allowedModelsFile(env), JSON.stringify({ models: ['a/b', { id: 'c/d' }, 'a/b'] }));
    expect(readAllowedModels(env).models.map(m => m.id)).toEqual(['a/b', 'c/d']);
  });

  test('a file that is not a list is an error naming the file, never "allow everything"', () => {
    mkdirSync(join(root, 'cfg', 'agent-teams'), { recursive: true });
    writeFileSync(allowedModelsFile(env), '{ nope');
    expect(() => readAllowedModels(env)).toThrow(/models\.json is not a valid allowed-models list/);
    writeFileSync(allowedModelsFile(env), JSON.stringify({ models: [{ hint: 'x' }] }));
    expect(runModels('list', undefined, {}, env)).toMatchObject({ code: 1, err: expect.stringContaining('every entry needs an "id"') });
  });

  test('a refusal names the allowed models; running members are only reported', () => {
    const allowed = listed();
    const why = modelRefusal(OFF, allowed, 'coder')!;
    expect(why).toContain(`coder: the model "${OFF}" is not on the user's allowed-models list`);
    for (const { id } of USER_LIST) expect(why).toContain(id);
    expect(modelRefusal('anthropic/claude-haiku-5-5', allowed)).toBeUndefined();
    expect(offList([{ label: 'reviewer-claude', model: OFF }, { label: 'ok', model: 'anthropic/claude-haiku-5-5' }], allowed)).toEqual([{ label: 'reviewer-claude', model: OFF }]);
  });

  test('Claude Code and Codex model names map to list entries and are checked too', () => {
    const allowed = listed();
    expect(listId('claude-haiku-5-5', 'claude')).toBe('anthropic/claude-haiku-5-5');
    expect(listId('claude-haiku-5-5')).toBe('anthropic/claude-haiku-5-5');
    expect(listId('opus', 'claude')).toBe('anthropic/claude-opus-5-5');
    expect(listId('gpt-5.5-codex', 'codex')).toBe('openai/gpt-5.5-codex');
    expect(listId('openrouter/openai/gpt-6.2-sol', 'opencode')).toBe('openrouter/openai/gpt-6.2-sol');
    for (const [model, provider] of [['claude-haiku-5-5', 'claude'], ['sonnet', 'claude'], ['anthropic/claude-opus-5-5', 'claude']] as const) expect(modelRefusal(model, allowed, 'c', provider)).toBeUndefined();
    const claude = modelRefusal('claude-sonnet-4-6', allowed, 'c', 'claude')!;
    expect(claude).toContain('the model "claude-sonnet-4-6" (anthropic/claude-sonnet-4-6 on the list) is not on the user\'s allowed-models list');
    expect(claude).toContain('gpt-6.2-sol');
    expect(modelRefusal('gpt-5.5-codex', allowed, 'c', 'codex')).toContain('openai/gpt-5.5-codex');
    expect(membersRefusal([{ label: 'c', model: 'claude-sonnet-4-6', provider: 'claude' }], allowed)).toContain('claude-sonnet-4-6');
    expect(membersRefusal([{ label: 'c', model: 'claude-haiku-5-5', provider: 'claude' }], allowed)).toBeUndefined();
    expect(membersRefusal([{ label: 'c', model: 'claude-sonnet-4-6', provider: 'claude' }], { models: [] })).toBeUndefined();
    expect(providerRefusal('claude-team/claude-haiku-5-5', allowed)).toBeUndefined();
    expect(providerRefusal('claude/claude-sonnet-4-6', allowed)).toContain('allowed-models list');
    expect(providerRefusal('codex/gpt-5.5-codex', allowed)).toContain('allowed-models list');
    expect(providerRefusal('claude', allowed)).toBeUndefined();
    expect(offList([{ label: 'old', model: 'claude-sonnet-4-6', provider: 'claude' }, { label: 'ok', model: 'claude-haiku-5-5', provider: 'claude' }], allowed)).toEqual([{ label: 'old', model: 'claude-sonnet-4-6' }]);
  });
});

describe('approve_team', () => {
  let store: TeamStore;
  let templates: string;
  const draft = (model: string) => {
    const file = join(root, 'draft.md');
    writeFileSync(file, BUILTIN_TEMPLATES['solo-review.md'].replace('worktree: yes', `worktree: yes\nmodel: ${model}`));
    return file;
  };
  const approve = (template: string, allowed: ReturnType<typeof readAllowedModels>) => {
    store = new TeamStore(join(root, 'teams'));
    templates = join(root, 'templates');
    mkdirSync(templates, { recursive: true });
    store.save({ id: 'big-change', name: 'Big change', workspaceId: 'w', directory: '/repo', serverId: 'srv_1', createdAt: 'now', members: [{ label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' }] });
    const tool = approveTeamTool(store, async () => templates, undefined, undefined, async () => true, () => allowed);
    const paseo = fakePaseo('srv_1');
    paseo.addAgent('o1').timeline = [{ type: 'user_message', text: 'Start a team.' }, { type: 'assistant_message', text: 'solo-review: a coder and a reviewer. OK?' }, { type: 'user_message', text: 'Yes, go ahead.' }];
    return tool.execute({ template }, { agent: hookAgent({ id: 'o1', metadata: { team: { project: 'Big change', label: 'orchestrator' } } }), paseo: paseo.api, signal: new AbortController().signal });
  };

  test('a template with a model off the list is refused, naming the list; no charter is recorded', async () => {
    const result = await approve(draft(OFF), listed());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Not approved');
    expect(result.text).toContain('anthropic/claude-opus-5-5, anthropic/claude-sonnet-5-5, anthropic/claude-haiku-5-5, openrouter/openai/gpt-6.2-sol');
    expect(store.get('big-change')!.charter).toBeUndefined();
  });

  test('a listed model is approved, and with no list any model is (behaviour unchanged)', async () => {
    expect((await approve(draft('anthropic/claude-haiku-5-5'), listed())).isError).toBeUndefined();
    expect((await approve(draft(OFF), { models: [] })).isError).toBeUndefined();
  });
});

describe('amend_team', () => {
  const ask = (model?: string): Array<{ type: string; text: string; messageId?: string }> => [{ type: 'user_message', text: 'Start solo-review', messageId: 'm-1' }, { type: 'user_message', text: `Add a communicator${model ? ` on ${model}` : ''} please`, messageId: 'm-2' }];
  const amend = async (model: string | undefined, allowed: ReturnType<typeof readAllowedModels>, change: Record<string, unknown> = { op: 'add', id: 'communicator', role: 'Posts', kind: 'communicator' }, conversation: Array<{ type: string; text: string; messageId?: string }> = ask(model)) => {
    const store = new TeamStore(join(root, 'teams'));
    const charter = buildCharter(parseTemplate(BUILTIN_TEMPLATES['solo-review.md']).template!);
    charter.approvedBy = 'm-1';
    Object.assign(charter.members.find(m => m.label === 'reviewer')!, { state: 'active', model: OFF });
    store.save({
      id: 'big-change', name: 'Big change', workspaceId: 'w', directory: '/repo', serverId: 'srv_1', createdAt: 'now', charter,
      members: [{ label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' }, { label: 'reviewer', serverId: 'srv_1', agentId: 'r1', provider: 'opencode', model: OFF, addedAt: 'now' }],
    });
    const tool = amendTeamTool(store, { replace: async () => ({ agentId: 'r2', message: 'replaced' }), impliedApproval: async () => true, allowedModels: () => allowed });
    const paseo = fakePaseo('srv_1');
    paseo.addAgent('o1').timeline = conversation;
    const result = await tool.execute({ changes: [{ ...change, ...(model ? { model } : {}) }] } as never, { agent: hookAgent({ id: 'o1', metadata: { team: { id: 'Big change', label: 'orchestrator' } } }), paseo: paseo.api, signal: new AbortController().signal });
    return { result, store };
  };

  test('a new member or a new model off the list is refused, naming the list; nothing is recorded', async () => {
    const { result, store } = await amend(OFF, listed());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Not amended');
    expect(result.text).toContain('openrouter/openai/gpt-6.2-sol');
    expect(store.get('big-change')!.charter!.members.map((m: { label: string }) => m.label)).not.toContain('communicator');
    expect((await amend(OFF, listed(), { op: 'replace', id: 'reviewer' })).result.isError).toBe(true);
  });

  test('a listed model passes; with no list any model passes; replacing or changing a member that already runs on an off-list model (no new model named) is not blocked', async () => {
    const ok = await amend('anthropic/claude-haiku-5-5', listed());
    expect(ok.result.isError).toBeUndefined();
    expect((await amend(OFF, { models: [] })).result.isError).toBeUndefined();
    const kept = await amend(undefined, listed(), { op: 'replace', id: 'reviewer' }, [...ask(), { type: 'assistant_message', text: 'I would replace the reviewer with a new agent. OK?' }, { type: 'user_message', text: 'Yes, go ahead.', messageId: 'm-4' }]);
    expect(kept.result.isError).toBeUndefined();
    const soft = await amend(undefined, listed(), { op: 'change', id: 'reviewer', role: 'Reviews with care' }, [...ask(), { type: 'assistant_message', text: 'I would give the reviewer a new role. OK?' }, { type: 'user_message', text: 'Yes, go ahead.', messageId: 'm-3' }]);
    expect(soft.result.isError).toBeUndefined();
  });
});

describe('launch_member', () => {
  let h: Harness;
  afterEach(() => h?.cleanup());
  const start = (model: string, allowed: ReturnType<typeof readAllowedModels> | undefined, provider: 'opencode' | 'claude' | 'codex' = 'opencode') => {
    h = harness([], [member('p1', { state: 'planned', model, provider })]);
    const real = h.store.get.bind(h.store);
    let polls = 0;
    h.store.get = (id: string) => {
      const team = real(id)!;
      if (++polls > 3) team.members.push({ label: 'p1', serverId: 'srv_1', agentId: 'agent-1', provider, addedAt: 'now' });
      return team;
    };
    return launchMember(h.paseo.api, { store: h.store, tasks: h.service, sleep: async () => {}, ...(allowed ? { allowedModels: () => allowed } : {}) }, real('guess')!, { member: 'p1' });
  };

  test('an opencode member on an off-list model is not launched; no agent is created', async () => {
    await expect(start(OFF, listed())).rejects.toThrow(/Not launched: p1: the model "anthropic\/claude-sonnet-4-6" is not on the user's allowed-models list.*gpt-6\.2-sol/);
    expect(h.paseo.calls.agentCreate ?? []).toHaveLength(0);
  });

  test('a claude or codex member is checked by its mapped list entry', async () => {
    await expect(start('claude-sonnet-4-6', listed(), 'claude')).rejects.toThrow(/Not launched: p1: the model "claude-sonnet-4-6" \(anthropic\/claude-sonnet-4-6 on the list\) is not on the user's allowed-models list/);
    expect(h.paseo.calls.agentCreate ?? []).toHaveLength(0);
    h.cleanup();
    await expect(start('gpt-5.5-codex', listed(), 'codex')).rejects.toThrow(/openai\/gpt-5\.5-codex/);
    h.cleanup();
    await start('claude-haiku-5-5', listed(), 'claude');
    expect((h.paseo.calls.agentCreate as Array<{ config: { provider: string } }>).map(c => c.config.provider)).toEqual(['claude/claude-haiku-5-5']);
  });

  test('a listed model launches; no list (or no deps) launches any model', async () => {
    await start('anthropic/claude-haiku-5-5', listed());
    expect(h.paseo.calls.agentCreate).toHaveLength(1);
    h.cleanup();
    await start(OFF, { models: [] });
    expect(h.paseo.calls.agentCreate).toHaveLength(1);
    h.cleanup();
    await start(OFF, undefined);
    expect(h.paseo.calls.agentCreate).toHaveLength(1);
  });
});

describe('aoo install and team start', () => {
  const ctx = (): AooContext => ({ env, store: new TeamStore(join(root, 'ah', 'teams'), undefined), home: join(root, 'home'), launchd: { present: () => false, run: async () => ({ ok: true, text: '' }) }, print: () => {} });
  const team = (): Team => ({ id: 'pr', name: 'PR watcher', directory: '/tmp/pr', workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [], orchestrator: { sessionId: 'ses_pr', agentId: 'agent-pr', serverId: 's', adoptedAt: '2026-12-01T00:00:00.000Z' }, charter: { template: 'pr-review-team', approval: 'supervised', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] } });
  const install = (list: typeof USER_LIST | undefined) => {
    if (list) writeAllowedModels({ models: list }, env);
    const c = ctx();
    c.store!.save(team());
    mkdirSync(join(root, 'home'), { recursive: true });
    return runAoo('install', { name: 'pr-review', team: 'PR watcher', set: ['repos=a/b'], yes: true }, c);
  };

  test('aoo install pr-review is refused when its template uses a model off the list, and installs nothing', async () => {
    const out = await install(USER_LIST.filter(m => m.id !== 'openrouter/openai/gpt-6.2-sol'));
    expect(out.code).not.toBe(0);
    expect(`${out.err}${out.out}`).toMatch(/pr-review is not installed.*openrouter\/openai\/gpt-6\.2-sol.*allowed-models list/s);
    expect(existsSync(join(root, 'cfg', 'agent-teams', 'templates', 'pr-review-team.md'))).toBe(false);
  });

  test('with the user\'s list, or with no list, it installs', async () => {
    expect((await install(USER_LIST)).code).toBe(0);
    rmSync(join(root, 'cfg'), { recursive: true, force: true });
    rmSync(join(root, 'ah'), { recursive: true, force: true });
    expect((await install(undefined)).code).toBe(0);
  });

  test('team start --spawn refuses an opencode orchestrator model off the list; no list: any', async () => {
    const input = { directory: '/repo', name: 'Big change', model: OFF };
    await expect(startTeam(fakePaseo().api, { ...input, allowedModels: listed() })).rejects.toThrow(/Not started: the orchestrator: the model .* is not on the user's allowed-models list/);
    await expect(startTeam(fakePaseo().api, { ...input, allowedModels: { models: [] } })).resolves.toMatchObject({ provider: `opencode/${OFF}` });
    await expect(startTeam(fakePaseo().api, { ...input })).resolves.toBeDefined();
    const claude = { directory: '/repo', name: 'Big change', provider: 'claude' as const };
    await expect(startTeam(fakePaseo().api, { ...claude, model: 'claude-sonnet-4-6', allowedModels: listed() })).rejects.toThrow(/Not started: the orchestrator: the model "claude-sonnet-4-6" \(anthropic\/claude-sonnet-4-6 on the list\)/);
    await expect(startTeam(fakePaseo().api, { ...claude, model: 'claude-opus-5-5', allowedModels: listed() })).resolves.toMatchObject({ provider: 'claude/claude-opus-5-5' });
    await expect(startTeam(fakePaseo().api, { ...claude, allowedModels: listed() })).resolves.toMatchObject({ provider: 'claude' });
  });
});

describe('the orchestrator is told to pick from the list', () => {
  const prompt = (allowedModels?: ReturnType<typeof readAllowedModels>) => buildTeamPrompt({ meta: { teamId: 'big-change', label: 'orchestrator' } as never, teamFile: '/x/TEAM.md', templatesDir: '/x/templates', ...(allowedModels ? { allowedModels } : {}) });

  test('with a list the prompt shows each model and its hint and says to pick by the worker\'s needs; with none it says nothing', () => {
    const text = prompt(listed());
    expect(text).toContain('- anthropic/claude-opus-5-5: hard work');
    expect(text).toContain('- openrouter/openai/gpt-6.2-sol');
    expect(text).toMatch(/pick from this list by what its work needs/);
    for (const text of [prompt(), prompt({ models: [] })]) expect(text).not.toMatch(/allows only these models/);
  });

  test('agents/orchestrator.md does not repeat it: the team prompt carries it', () => {
    expect(readFileSync(join(__dirname, '../../agents/orchestrator.md'), 'utf8')).not.toMatch(/allowed-models list[\s\S]*by what the member's work needs/);
  });
});
