// G7 C2/C5: a member whose model is gone moves to the fallback the user declared with no user turn; every other move still needs the user.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import type { Change } from '../../server/teams/amend';
import { runModels } from '../../server/models/command';
import { fallbacksOf, readAllowedModels, writeAllowedModels, modelRefusal, type AllowedModels } from '../../server/models';
import { TeamStore } from '../../server/team/store';
import { amendTeamTool } from '../../server/team/tools';
import type { Team } from '../../server/model';
import { fakePaseo, hookAgent } from '../helpers/fakes';

const DEAD = 'anthropic/claude-sonnet-5-5';
const FALLBACK = 'openrouter/anthropic/claude-sonnet-5.5';
const LIST: AllowedModels = {
  models: [
    { id: DEAD, hint: 'general work', fallback: [FALLBACK] },
    { id: FALLBACK },
    { id: 'anthropic/claude-opus-5-5' },
    { id: 'openrouter/openai/gpt-6.2-sol' },
  ],
};
const approved = [{ type: 'user_message', text: 'Start solo-review', messageId: 'm-approved' }];

describe('the fallback of an allowed model', () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-models-'));
    env = { XDG_CONFIG_HOME: join(root, 'cfg'), AGENT_TEAMS_HOME: join(root, 'ah') };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('it is read and written, and listed; one that is not on the list itself makes the file invalid, never a way round the list', () => {
    writeAllowedModels(LIST, env);
    expect(readAllowedModels(env).models[0]).toEqual({ id: DEAD, hint: 'general work', fallback: [FALLBACK] });
    expect(runModels('list', undefined, {}, env).out).toContain(`${DEAD}: general work (fallback: ${FALLBACK})`);
    writeAllowedModels({ models: [{ id: DEAD, fallback: ['somewhere/else'] }, { id: FALLBACK }] }, env);
    expect(() => readAllowedModels(env)).toThrow(/fallback somewhere\/else of .* is not on the list itself/);
    writeAllowedModels({ models: [{ id: DEAD, fallback: [DEAD] }] }, env);
    expect(() => readAllowedModels(env)).toThrow(/is its own fallback/);
    writeAllowedModels({ models: [{ id: DEAD, fallback: 'x' as never }] }, env);
    expect(() => readAllowedModels(env)).toThrow(/not a list of model ids/);
  });

  test('`models add --fallback` takes only models already on the list; `remove` takes the model off every fallback too', () => {
    runModels('add', DEAD, {}, env);
    expect(runModels('add', DEAD, { fallback: FALLBACK }, env)).toMatchObject({ code: 1, err: expect.stringContaining('must be another model on the list') });
    expect(runModels('add', FALLBACK, {}, env).code).toBe(0);
    expect(runModels('add', DEAD, { fallback: ` ${FALLBACK} ,` }, env).out).toContain(`fallback ${FALLBACK}`);
    expect(readAllowedModels(env).models[0]!.fallback).toEqual([FALLBACK]);
    expect(runModels('add', DEAD, { fallback: DEAD }, env).code).toBe(1);
    expect(runModels('remove', FALLBACK, {}, env).code).toBe(0);
    expect(readAllowedModels(env)).toEqual({ models: [{ id: DEAD }] });
  });

  test('fallbacksOf: those of the list entry the model names (a Claude Code name too); none off the list or with none declared', () => {
    expect(fallbacksOf(DEAD, LIST, 'opencode')).toEqual([FALLBACK]);
    expect(fallbacksOf('claude-sonnet-5-5', LIST, 'claude')).toEqual([FALLBACK]);
    expect(fallbacksOf(FALLBACK, LIST, 'opencode')).toEqual([]);
    expect(fallbacksOf('anthropic/claude-sonnet-4-6', LIST, 'opencode')).toEqual([]);
    expect(fallbacksOf(DEAD, { models: [{ id: DEAD, fallback: [FALLBACK] }] }, 'opencode')).toEqual([]);
    expect(modelRefusal(FALLBACK, LIST)).toBeUndefined();
  });
});

describe('amend_team: a member whose model is gone moves to its declared fallback (C2), and only that (C5)', () => {
  let root: string;
  let store: TeamStore;
  let replaced: Array<{ label: string; why: string; origin: string; modelChanged: boolean }>;
  let gone: Record<string, string | undefined>;
  let offered: string[];
  let list: AllowedModels;

  const team = (): Team => {
    const charter = { ...buildCharter(parseTemplate(BUILTIN_TEMPLATES['solo-review.md']).template!), approvedBy: 'm-approved' };
    Object.assign(charter.members.find(m => m.label === 'reviewer')!, { state: 'active', provider: 'opencode', model: DEAD });
    return {
      id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: 'now',
      members: [
        { label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' },
        { label: 'reviewer', serverId: 'srv_1', agentId: 'r1', provider: 'opencode', launchedAs: `opencode-team/${DEAD}`, addedAt: 'now' },
      ],
      charter,
    };
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-amend-'));
    store = new TeamStore(join(root, 'teams'));
    store.save(team());
    replaced = [];
    gone = { reviewer: `opencode-team/${DEAD}` };
    offered = [`opencode/${FALLBACK}`];
    list = LIST;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const call = (changes: Change[], options: { conversation?: Array<{ type: string; text: string; messageId?: string }>; unattended?: boolean; noHooks?: boolean; list?: boolean; during?: () => void } = {}) => {
    const tool = amendTeamTool(store, {
      replace: async (_paseo, _team, label, why, origin, modelChanged) => { replaced.push({ label, why, origin, modelChanged }); return { agentId: 'r2', message: `${label} was replaced with a new worker (agent r2).` }; },
      impliedApproval: async () => true,
      allowedModels: () => list,
      ...(options.noHooks ? {} : { modelGone: async (_p: unknown, _t: unknown, label: string, instead?: string) => { options.during?.(); return instead !== undefined && !offered.includes(instead) ? undefined : gone[label]; } }),
    });
    const paseo = fakePaseo('srv_1');
    paseo.addAgent('o1').timeline = options.conversation ?? approved;
    return tool.execute({ changes } as never, { agent: hookAgent({ id: 'o1', metadata: { team: { id: 'Big change', label: 'orchestrator', ...(options.unattended ? { unattended: true } : {}) } } }), paseo: paseo.api, signal: new AbortController().signal } as never);
  };
  const move: Change = { op: 'replace', id: 'reviewer', model: FALLBACK };
  const refused = (result: { isError?: boolean; text?: string }) => expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Not amended') });
  const untouched = () => {
    expect(replaced).toEqual([]);
    expect(store.get('big-change')!.charter!.changes).toBeUndefined();
    expect(store.get('big-change')!.charter!.members.find(m => m.label === 'reviewer')!.model).toBe(DEAD);
  };

  test('C2: the model is gone and the new one is its declared fallback, on the list and offered: replaced with no user turn, recorded as a verified recovery', async () => {
    const result = await call([move]);
    expect(result.isError).toBeUndefined();
    expect(replaced).toEqual([{ label: 'reviewer', why: expect.stringContaining('recovery verified by the plugin'), origin: 'recovery', modelChanged: true }]);
    const charter = store.get('big-change')!.charter!;
    expect(charter.members.find(m => m.label === 'reviewer')).toMatchObject({ model: FALLBACK, provider: 'opencode' });
    expect(charter.changes!.at(-1)).toContain(`${DEAD} is gone from its provider's catalog; ${FALLBACK} is the user's declared fallback`);
    expect(charter.approvedBy).toBe('m-approved');
  });

  test('C2: no fallback declared for the model, or none named: the user is asked (the ordinary refusal)', async () => {
    list = { models: LIST.models.map(({ fallback: _f, ...m }) => m) };
    refused(await call([move]));
    untouched();
    list = LIST;
    refused(await call([{ op: 'replace', id: 'reviewer', model: 'anthropic/claude-opus-5-5' }]));
    untouched();
  });

  test('C5: a model off the list is refused even when it is named as a fallback by hand, and one that is on it but is not the declared fallback needs the user', async () => {
    list = { models: [{ id: DEAD, fallback: [FALLBACK] }] };
    expect((await call([move])).isError).toBe(true);
    untouched();
    list = LIST;
    refused(await call([{ op: 'replace', id: 'reviewer', model: 'openrouter/openai/gpt-6.2-sol' }]));
    untouched();
  });

  test('C5: nothing proves the model gone (healthy, or never looked at twice): the move needs the user, whatever the caller says', async () => {
    gone = {};
    refused(await call([move]));
    untouched();
    expect((await call([move], { noHooks: true })).isError).toBe(true);
    untouched();
  });

  test('C5: the fallback itself is not offered by the catalog now: not moved', async () => {
    offered = [];
    refused(await call([move]));
    untouched();
  });

  test('C5: only the model moves: a provider, role, checks, worktree or any other setting in the same change needs the user', async () => {
    for (const extra of [{ provider: 'opencode' }, { role: 'Reviews everything' }, { checks: ['coder'] }, { talksTo: ['coder'] }, { retire: 'keep' as const }, { context: 'Post to Slack.' }, { kind: 'communicator' }]) {
      refused(await call([{ ...move, ...extra } as Change]));
    }
    untouched();
  });

  test('C5: a batch with one change the proof does not cover (another member, an add, a remove) is not moved without the user', async () => {
    refused(await call([move, { op: 'add', id: 'communicator', role: 'Posts', kind: 'communicator' }]));
    refused(await call([move, { op: 'remove', id: 'coder' }]));
    untouched();
  });

  test('C5: one call moves one member: two members on the same dead model, or a replace and another change, are the user\'s', async () => {
    store.update('big-change', t => {
      t.members.push({ label: 'coder', serverId: 'srv_1', agentId: 'c1', provider: 'opencode', launchedAs: `opencode-team/${DEAD}`, addedAt: 'now' });
      Object.assign(t.charter!.members.find(m => m.label === 'coder')!, { state: 'active', provider: 'opencode', model: DEAD });
    });
    gone = { reviewer: `opencode-team/${DEAD}`, coder: `opencode-team/${DEAD}` };
    for (const second of [{ op: 'replace', id: 'coder', model: FALLBACK }, { op: 'change', id: 'coder', model: FALLBACK }]) {
      const result = await call([move, second as Change]);
      expect(result, JSON.stringify(second)).toMatchObject({ isError: true });
    }
    untouched();
    expect((await call([move])).isError).toBeUndefined();
    expect(replaced.map(r => r.label)).toEqual(['reviewer']);
  });

  test('C5: the member is retired, re-modelled or re-launched while the catalog is being asked: nothing is applied', async () => {
    const changes: Array<(t: Team) => void> = [
      t => { t.members = t.members.filter(m => m.label !== 'reviewer'); t.charter!.members.find(m => m.label === 'reviewer')!.state = 'retired'; },
      t => { t.charter!.members.find(m => m.label === 'reviewer')!.model = 'anthropic/claude-opus-5-5'; },
      t => { t.members.find(m => m.label === 'reviewer')!.agentId = 'r9'; },
    ];
    for (const edit of changes) {
      store.save(team());
      const result = await call([move], { during: () => store.update('big-change', edit) });
      expect(result.isError).toBe(true);
      expect(replaced).toEqual([]);
      expect(store.get('big-change')!.charter!.changes).toBeUndefined();
    }
  });

  test('C5: the user takes the fallback off the list (or off the model) while the catalog is read: the move is not applied, and the member is not launched on it', async () => {
    for (const revoke of [() => { list = { models: LIST.models.filter(m => m.id !== FALLBACK).map(({ fallback: _f, ...m }) => m) }; }, () => { list = { models: LIST.models.map(({ fallback: _f, ...m }) => m) }; }]) {
      list = LIST;
      store.save(team());
      let looks = 0;
      const result = await call([move], { during: () => { if (++looks === 2) revoke(); } });
      expect(result).toMatchObject({ isError: true, text: expect.stringContaining('no longer a declared fallback') });
      untouched();
    }
  });

  test('C5: a member on another host is not moved on this daemon\'s catalog', async () => {
    store.update('big-change', t => { t.members.find(m => m.label === 'reviewer')!.host = 'laptop'; });
    refused(await call([move]));
    store.save(team());
    store.update('big-change', t => { t.members.find(m => m.label === 'reviewer')!.serverId = 'srv_2'; });
    refused(await call([move]));
    untouched();
  });

  test('C5: a member that is not on the roster (planned, retired) is not moved by the fallback', async () => {
    store.update('big-change', t => { t.members = t.members.filter(m => m.label !== 'reviewer'); t.charter!.members.find(m => m.label === 'reviewer')!.state = 'retired'; });
    refused(await call([move]));
    expect(replaced).toEqual([]);
  });

  test('C5: an unattended team (nobody to ask) does not move a member either, and a change (not replace) of a running member is refused', async () => {
    expect(await call([move], { unattended: true })).toMatchObject({ isError: true, text: expect.stringContaining('only the user can move it') });
    expect((await call([{ op: 'change', id: 'reviewer', model: FALLBACK }])).isError).toBe(true);
    untouched();
  });

  test('the fallback is used once: afterwards the member runs on it, and moving it again needs the user (or its own proof and declared fallback)', async () => {
    expect((await call([move])).isError).toBeUndefined();
    gone = { reviewer: `opencode-team/${FALLBACK}` };
    refused(await call([{ op: 'replace', id: 'reviewer', model: DEAD }]));
    expect(replaced).toHaveLength(1);
  });
});
