import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { Approvals, permissionTool } from '../../server/team/approvals';
import { allowResponse, persistsAllow } from '../../server/team/actionGrants';
import { folderGrantsOf } from '../../server/team/ownPaths';
import { PermissionPolicy } from '../../server/team/permissions';
import { TeamStore } from '../../server/team/store';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

// G10 C6: an allow is an allow always. The one the plugin sends selects the provider's "Always allow" (and an outside post never does, C4), and what
// the user allowed is kept for the member: it survives a restart (a new store over the same files, a new policy and approvals) and a narrower or
// repeated request is not asked again.
let h: Harness;
let policy: PermissionPolicy;
let approvals: Approvals;
let base: string;
let other: string;

const ALWAYS = [{ id: 'once', label: 'Allow', behavior: 'allow' }, { id: 'always', label: 'Always allow', behavior: 'allow' }, { id: 'reject', label: 'Deny', behavior: 'deny' }];

const build = (store: TeamStore) => {
  policy = new PermissionPolicy({ store });
  approvals = new Approvals({ store, confirmMs: 5, released: (teamId, label) => policy.release(teamId, label) });
};
const setUp = (approval: 'everywhere' | 'orchestrator-only', external: 'ask' | 'auto' = 'ask') => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-flow-')));
  other = join(base, 'elsewhere');
  mkdirSync(join(other, 'deep', 'er'), { recursive: true });
  const members = [member('coder-1'), member('comm', { kind: 'communicator' })];
  h = harness(['coder-1', 'comm'], members);
  h.store.update('guess', team => {
    team.charter = { ...charter(members), approval, external, externalTools: ['slack'], ...(external === 'auto' ? { destinations: { slack: { channels: ['#eng'] } } } : {}) };
  });
  build(h.store);
};
afterEach(() => {
  h?.cleanup();
  if (base) rmSync(base, { recursive: true, force: true });
});

const agent = (label: string) => hookAgent({ id: `a-${label}`, provider: 'opencode-team', metadata: { team: { id: 'Guess', label } } });
const dir = (patterns: string[], id = 'req_1') => ({ id, provider: 'opencode', name: 'external_directory', kind: 'tool', input: { patterns }, actions: ALWAYS }) as never;
const bash = (command: string, id = 'req_b') => ({ id, provider: 'opencode', name: 'bash', kind: 'tool', input: { command }, actions: ALWAYS }) as never;
const slack = (name: string, tool: string, id: string) => ({ id, provider: 'opencode', name, kind: 'tool', mcp: { server: 'slack', tool }, actions: ALWAYS }) as never;
const verdictOf = async (label: string, request: never) => (await policy.onPermission(h.paseo.api, agent(label), request))?.action;
const waiting = (label: string, ...requests: unknown[]) => { (h.paseo.agents.get(`a-${label}`) ?? h.paseo.addAgent(`a-${label}`)).pendingPermissions = requests as never; };
const conversation = (...entries: Array<{ type: 'user_message' | 'assistant_message'; text: string; messageId?: string }>) => { (h.paseo.agents.get('a-orchestrator') ?? h.paseo.addAgent('a-orchestrator')).timeline = entries; };
const run = (input: Record<string, unknown>) => {
  const t = permissionTool(h.store, approvals);
  const context: AgentToolContext = { agent: hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } }), paseo: h.paseo.api, signal: new AbortController().signal };
  return t.execute(t.input.parse(input), context);
};
const yes = async (member: string, requestId: string, reply = 'yes') => {
  const asked = JSON.parse((await run({ member, requestId })).text!).asked as { ref: string; question: string };
  conversation({ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: reply, messageId: `m-${requestId}` });
  return run({ member, answer: 'allow', ref: asked.ref, requestId });
};
const responses = () => h.paseo.permissionResponses.map(r => `${r.requestId}:${JSON.stringify(r.response)}`);

describe('the allow that is sent', () => {
  test('allowResponse selects the always action only when the provider offers it and the allow is not for a post', () => {
    expect(allowResponse({ actions: ALWAYS as never }, true)).toEqual({ behavior: 'allow', selectedActionId: 'always' });
    expect(allowResponse({ actions: ALWAYS as never }, false)).toEqual({ behavior: 'allow' });
    expect(allowResponse({}, true)).toEqual({ behavior: 'allow' });
    expect(allowResponse({ actions: [{ id: 'always', label: 'x', behavior: 'deny' }] as never }, true)).toEqual({ behavior: 'allow' });
    expect(persistsAllow({ kind: 'action', what: 'shell' })).toBe(true);
    expect(persistsAllow({ kind: 'external', server: 's', tool: 't', read: false, looksRead: true, service: 's', services: [] })).toBe(true);
    expect(persistsAllow({ kind: 'external', server: 's', tool: 't', read: false, looksRead: false, service: 's', services: [] })).toBe(false);
    expect(persistsAllow({ kind: 'gh-write' })).toBe(false);
    expect(persistsAllow({ kind: 'interaction' })).toBe(false);
  });

  test('orchestrator-only: the plugin\'s own allow of a folder and of a command is an allow always', async () => {
    setUp('orchestrator-only');
    expect(await verdictOf('coder-1', dir([`${other}/*`]))).toBe('allow');
    expect(await verdictOf('coder-1', bash('npm test'))).toBe('allow');
    expect(responses()).toEqual([`req_1:${JSON.stringify({ behavior: 'allow', selectedActionId: 'always' })}`, `req_b:${JSON.stringify({ behavior: 'allow', selectedActionId: 'always' })}`]);
  });

  test('a post that policy allows (external: auto) is allowed once, never always', async () => {
    setUp('orchestrator-only', 'auto');
    expect(await verdictOf('comm', slack('slack_slack_post_message', 'slack_post_message', 'req_p'))).toBe('allow');
    expect(responses()).toEqual([`req_p:${JSON.stringify({ behavior: 'allow' })}`]);
  });
});

describe('what the user allowed is kept for the member', () => {
  beforeEach(() => setUp('everywhere'));

  test('a folder: the yes is sent as always; after a restart the folder, a subfolder and a deeper one are not asked again', async () => {
    expect(await verdictOf('coder-1', dir([`${other}/*`]))).toBe('user');
    waiting('coder-1', dir([`${other}/*`], 'req_f'));
    expect((await yes('coder-1', 'req_f')).isError).toBeUndefined();
    expect(responses()).toEqual([`req_f:${JSON.stringify({ behavior: 'allow', selectedActionId: 'always' })}`]);
    h.paseo.permissionResponses.length = 0;
    h.paseo.sends.length = 0;
    // A restart or a reload: a new store over the same files, a new policy.
    const reopened = new TeamStore(join(h.root, 'teams'));
    build(reopened);
    expect(folderGrantsOf(reopened.get('guess'), 'coder-1')).toEqual([other]);
    for (const path of [`${other}/*`, `${other}/deep/*`, `${other}/deep/er/file.ts`]) expect(await verdictOf('coder-1', dir([path], `again-${path}`)), path).toBe('allow');
    expect(h.paseo.sends).toEqual([]);
  });

  test('a command: after the yes the same command is not asked again (a restart included), another command still is', async () => {
    expect(await verdictOf('coder-1', bash('npm test'))).toBe('user');
    waiting('coder-1', bash('npm   test', 'req_b1'));
    expect((await yes('coder-1', 'req_b1')).isError).toBeUndefined();
    expect(responses()).toEqual([`req_b1:${JSON.stringify({ behavior: 'allow', selectedActionId: 'always' })}`]);
    build(new TeamStore(join(h.root, 'teams')));
    expect(await verdictOf('coder-1', bash('npm test', 'again'))).toBe('allow');
    expect(await verdictOf('coder-1', bash('rm -rf x', 'other'))).toBe('user');
  });

  test('a command grant is for that member and that tool only; a replaced agent keeps it', async () => {
    waiting('coder-1', bash('npm test', 'req_b1'));
    await yes('coder-1', 'req_b1');
    h.store.update('guess', t => { t.members.find(m => m.label === 'coder-1')!.agentId = 'a-new'; });
    expect(await verdictOf('coder-1', bash('npm test', 'again'))).toBe('allow');
    expect(await verdictOf('comm', bash('npm test', 'again2'))).toBe('user');
    expect(h.team().actionGrants).toHaveLength(1);
  });

  test('a batch yes keeps the commands too; a post is not in the batch (it keeps its own yes) and is never kept', async () => {
    waiting('coder-1', bash('npm test', 'req_b1'), dir([`${other}/*`], 'req_f'));
    waiting('comm', slack('slack_slack_post_message', 'slack_post_message', 'req_p'));
    const asked = JSON.parse((await run({ member: 'all' })).text!).asked as { ref: string; question: string };
    conversation({ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'approve all', messageId: 'm-all' });
    const result = await run({ member: 'all', answer: 'allow', ref: asked.ref });
    expect(result.isError).toBeUndefined();
    expect(h.team().actionGrants?.map(g => g.key)).toEqual(['npm test']);
    expect(await verdictOf('coder-1', bash('npm test', 'again'))).toBe('allow');
    expect(await verdictOf('coder-1', dir([`${other}/deep/*`], 'again-f'))).toBe('allow');
    expect(await verdictOf('comm', slack('slack_slack_post_message', 'slack_post_message', 'again-p'))).toBe('user');
    expect(responses().filter(r => r.startsWith('req_p'))).toEqual([]);
  });

  test('G10 C5: three identical waiting requests are one notice and one question, and one yes answers all three; a different command stays its own', async () => {
    const told = () => h.paseo.sends.filter(s => s.agentId === 'a-orchestrator' && s.text.startsWith('[permission]')).length;
    const three = [bash('npm test', 'r1'), bash('npm test', 'r2'), bash('npm test', 'r3')];
    waiting('coder-1', ...three);
    for (const request of three) await verdictOf('coder-1', request);
    expect(told()).toBe(1);
    waiting('coder-1', ...three, bash('npm run lint', 'r4'));
    await verdictOf('coder-1', bash('npm run lint', 'r4'));
    expect(told()).toBe(2);
    waiting('coder-1', ...three);
    const asked = JSON.parse((await run({ member: 'coder-1', requestId: 'r1' })).text!).asked as { ref: string; question: string };
    expect(asked.question).toContain('3 identical requests wait');
    conversation({ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'yes', messageId: 'm-3' });
    expect((await run({ member: 'coder-1', answer: 'allow', ref: asked.ref, requestId: 'r1' })).isError).toBeUndefined();
    expect(responses().map(r => r.split(':')[0])).toEqual(['r1', 'r2', 'r3']);
  });

  test('a no is not kept: the same request asks again', async () => {
    waiting('coder-1', bash('npm test', 'req_b1'));
    await run({ member: 'coder-1', answer: 'deny', requestId: 'req_b1' });
    expect(h.team().actionGrants).toBeUndefined();
    expect(await verdictOf('coder-1', bash('npm test', 'again'))).toBe('user');
  });
});

// G10 C8: every path that grants once is recorded as allow always, with the C6 scope. The orchestrator's yes (team_permission) and a batch yes send the
// always allow (above and in approvals tests); here the user's own click, "allow once", in Paseo or in the member's pane (`agent.permission.after`).
describe('C8: an allow once given in Paseo or in the pane is kept as an allow always', () => {
  const once = { behavior: 'allow', selectedActionId: 'once' } as never;
  const resolved = (label: string, id: string, resolution: never = once) => policy.onResolved(agent(label) as never, id, resolution);

  beforeEach(() => setUp('everywhere'));

  test('a folder: allowed once in the pane, the folder, a subfolder and a deeper one are not asked again (a restart included)', async () => {
    expect(await verdictOf('coder-1', dir([`${other}/*`], 'p1'))).toBe('user');
    expect(await resolved('coder-1', 'p1')).toBe(true);
    expect(folderGrantsOf(h.store.get('guess'), 'coder-1')).toEqual([other]);
    h.paseo.sends.length = 0;
    build(new TeamStore(join(h.root, 'teams')));
    for (const path of [`${other}/*`, `${other}/deep/*`, `${other}/deep/er/file.ts`]) expect(await verdictOf('coder-1', dir([path], `again-${path}`)), path).toBe('allow');
    expect(h.paseo.sends).toEqual([]);
  });

  test('a command: allowed once in Paseo, the same command is not asked again; another command still is', async () => {
    expect(await verdictOf('coder-1', bash('npm test', 'p2'))).toBe('user');
    expect(await resolved('coder-1', 'p2')).toBe(true);
    expect(await verdictOf('coder-1', bash('npm test', 'p2b'))).toBe('allow');
    expect(await verdictOf('coder-1', bash('rm -rf build', 'p2c'))).toBe('user');
  });

  test('a deny, an unknown request and a request answered twice record nothing', async () => {
    expect(await verdictOf('coder-1', dir([`${other}/*`], 'p3'))).toBe('user');
    expect(await resolved('coder-1', 'p3', { behavior: 'deny', message: 'no' } as never)).toBe(false);
    expect(await resolved('coder-1', 'never-asked')).toBe(false);
    expect(await verdictOf('coder-1', dir([`${other}/*`], 'p3b'))).toBe('user');
    expect(await resolved('coder-1', 'p3b')).toBe(true);
    expect(await resolved('coder-1', 'p3b')).toBe(false);
    expect(folderGrantsOf(h.store.get('guess'), 'coder-1')).toEqual([other]);
  });

  test('an outside post allowed once stays once (C4): asked again the next time', async () => {
    expect(await verdictOf('comm', slack('slack_slack_post_message', 'slack_post_message', 'p4'))).toBe('user');
    expect(await resolved('comm', 'p4')).toBe(false);
    expect(await verdictOf('comm', slack('slack_slack_post_message', 'slack_post_message', 'p4b'))).toBe('user');
  });

  test('a request that names no path is allowed once and remembers nothing', async () => {
    expect(await verdictOf('coder-1', dir([], 'p5'))).toBe('user');
    expect(await resolved('coder-1', 'p5')).toBe(false);
    expect(folderGrantsOf(h.store.get('guess'), 'coder-1')).toEqual([]);
  });

  test('the plugin\'s own yes (team_permission) is already kept: its resolved event records nothing more', async () => {
    expect(await verdictOf('coder-1', dir([`${other}/*`], 'p6'))).toBe('user');
    waiting('coder-1', dir([`${other}/*`], 'p6'));
    expect((await yes('coder-1', 'p6')).isError).toBeUndefined();
    expect(await resolved('coder-1', 'p6', { behavior: 'allow', selectedActionId: 'always' } as never)).toBe(false);
    expect(folderGrantsOf(h.store.get('guess'), 'coder-1')).toEqual([other]);
  });
});

// G10 C6 (the plugin's own allows are kept too) and C5 (hooks that overlap are one notice).
describe('C6: what the plugin allowed on its own is kept for the member', () => {
  const ONCE_ONLY = [{ id: 'once', label: 'Allow', behavior: 'allow' }, { id: 'reject', label: 'Deny', behavior: 'deny' }];
  const plainBash = (command: string, id: string) => ({ ...(bash(command, id) as object), actions: ONCE_ONLY }) as never;
  const plainDir = (patterns: string[], id: string) => ({ ...(dir(patterns, id) as object), actions: ONCE_ONLY }) as never;

  test('orchestrator-only: an allowed command and an allowed outside folder are saved, even when the provider offers no always action; they survive a restart and a replace', async () => {
    setUp('orchestrator-only');
    expect(await verdictOf('coder-1', plainBash('npm test', 'a1'))).toBe('allow');
    expect(await verdictOf('coder-1', plainDir([`${other}/*`], 'a2'))).toBe('allow');
    const reopened = new TeamStore(join(h.root, 'teams'));
    expect(folderGrantsOf(reopened.get('guess'), 'coder-1')).toEqual([other]);
    expect((reopened.get('guess')!.actionGrants ?? []).map(g => `${g.label}:${g.key}`)).toEqual(['coder-1:npm test']);
    // The team is later changed to everywhere: the same requests are still not asked.
    reopened.update('guess', team => { team.charter = { ...team.charter!, approval: 'everywhere' }; });
    build(reopened);
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-1')!.agentId = 'a-coder-1'; });
    expect(await verdictOf('coder-1', plainBash('npm test', 'a3'))).toBe('allow');
    expect(await verdictOf('coder-1', plainDir([`${other}/deep/*`], 'a4'))).toBe('allow');
    expect(h.paseo.sends).toEqual([]);
    expect(await verdictOf('coder-1', plainBash('rm -rf build', 'a5'))).toBe('user');
  });

  test('the same allow is saved once, and an outside post is never saved', async () => {
    setUp('orchestrator-only', 'auto');
    for (const id of ['b1', 'b2', 'b3']) await verdictOf('coder-1', plainBash('npm test', id));
    expect((h.store.get('guess')!.actionGrants ?? []).length).toBe(1);
    expect(await verdictOf('comm', slack('slack_slack_post_message', 'slack_post_message', 'b4'))).toBe('allow');
    expect((h.store.get('guess')!.actionGrants ?? []).filter(g => g.label === 'comm')).toEqual([]);
  });

  test('a folder the user let a member reach is not asked again, though it is another team\'s or the member is on another host', async () => {
    setUp('orchestrator-only');
    h.store.update('guess', team => {
      Object.assign(team.members.find(m => m.label === 'coder-1')!, { host: 'mac-mini', cwd: '/srv/work/coder-1/' });
      team.folderGrants = [{ label: 'coder-1', agentId: 'a-coder-1', dir: other, grantedAt: 'now', anchor: 'm' }];
    });
    expect(await verdictOf('coder-1', dir([`${other}/*`], 'c1'))).toBe('allow');
    expect(await verdictOf('coder-1', dir([`${base}/not-granted/*`], 'c2'))).toBe('user');
  });
});

describe('C5: hooks for one decision that overlap are one notice', () => {
  beforeEach(() => setUp('everywhere'));

  test('two identical commands raised at the same moment tell the orchestrator once', async () => {
    waiting('coder-1', bash('npm run lint', 'o1'), bash('npm run lint', 'o2'));
    await Promise.all([verdictOf('coder-1', bash('npm run lint', 'o1')), verdictOf('coder-1', bash('npm run lint', 'o2'))]);
    expect(h.paseo.sends.filter(s => s.text.startsWith('[permission]')).length).toBe(1);
    await Promise.all([verdictOf('coder-1', bash('npm run build', 'o3')), verdictOf('coder-1', bash('npm run build', 'o4')), verdictOf('coder-1', bash('npm run build', 'o5'))]);
    expect(h.paseo.sends.filter(s => s.text.startsWith('[permission]')).length).toBe(2);
  });
});

// G10 C6 + C8: a read-only command (`pwd`) is an action for a member, so every path that allows it once keeps it.
describe('C8: a read-only command is kept by every path like any other command', () => {
  beforeEach(() => setUp('everywhere'));
  const again = async (id: string) => {
    build(new TeamStore(join(h.root, 'teams')));
    return verdictOf('coder-1', bash('pwd', id));
  };

  test('allowed once in the host or the pane', async () => {
    expect(await verdictOf('coder-1', bash('pwd', 'w1'))).toBe('user');
    expect(await policy.onResolved(agent('coder-1') as never, 'w1', { behavior: 'allow', selectedActionId: 'once' } as never)).toBe(true);
    expect(await again('w1b')).toBe('allow');
  });

  test('the orchestrator\'s single yes', async () => {
    expect(await verdictOf('coder-1', bash('pwd', 'w2'))).toBe('user');
    waiting('coder-1', bash('pwd', 'w2'));
    expect((await yes('coder-1', 'w2')).isError).toBeUndefined();
    expect(await again('w2b')).toBe('allow');
  });

  test('a batch yes', async () => {
    expect(await verdictOf('coder-1', bash('pwd', 'w3'))).toBe('user');
    waiting('coder-1', bash('pwd', 'w3'));
    const asked = JSON.parse((await run({ member: 'all' })).text!).asked as { ref: string; question: string };
    conversation({ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'approve all', messageId: 'm-w3' });
    expect((await run({ member: 'all', answer: 'allow', ref: asked.ref })).isError).toBeUndefined();
    expect(await again('w3b')).toBe('allow');
  });

  test('more than two hundred commands the plugin allowed on its own are all kept', async () => {
    setUp('orchestrator-only');
    for (let n = 0; n < 205; n++) await verdictOf('coder-1', bash(`echo step-${n}`, `m${n}`));
    build(new TeamStore(join(h.root, 'teams')));
    h.store.update('guess', team => { team.charter = { ...team.charter!, approval: 'everywhere' }; });
    build(new TeamStore(join(h.root, 'teams')));
    expect(await verdictOf('coder-1', bash('echo step-204', 'm-again'))).toBe('allow');
  });
});
