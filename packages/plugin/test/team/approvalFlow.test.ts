import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { Approvals, permissionTool } from '../../server/team/approvals';
import { mentioned, replyKind } from '../../server/team/confirm';
import { folderGrantsOf, ownRoots, repoPathsOf, tempBases, worktreeHomes } from '../../server/team/ownPaths';
import { PermissionPolicy } from '../../server/team/permissions';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

// T-914: the approval flow of a team whose records are as sparse as the real one's (no repo field in the charter, no worktree on the roster):
// what a member does in its own repo and worktrees never asks; what the user allows is remembered for the folder and everything under it.
let h: Harness;
let policy: PermissionPolicy;
let approvals: Approvals;
let base: string;
let repo: string;
let home: string;
let other: string;

const setUp = (rules: string, approval: 'everywhere' | 'orchestrator-only' = 'everywhere') => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-flow-')));
  repo = join(base, 'projects', 'agent-teams');
  home = `${repo}-wt`;
  other = join(base, 'elsewhere');
  for (const dir of [join(repo, '.git'), join(repo, 'packages', 'plugin'), home, join(home, 'coder-1'), join(home, 'coder-2-notify'), other, join(other, 'deep', 'er')]) mkdirSync(dir, { recursive: true });
  const members = [member('coder-1'), member('coder-2'), member('comm', { kind: 'communicator' })];
  h = harness(['coder-1', 'coder-2', 'comm'], members);
  h.store.update('guess', team => { team.charter = { ...charter(members), approval, rules, externalTools: ['slack'] }; });
  policy = new PermissionPolicy({ store: h.store });
  approvals = new Approvals({ store: h.store, confirmMs: 5, released: (teamId, label) => policy.release(teamId, label) });
};
beforeEach(() => setUp(`Rules\nRepos: agent-teams at ${join(base ?? '', 'x')}, nothing.`));
afterEach(() => {
  h.cleanup();
  rmSync(base, { recursive: true, force: true });
});

const agent = (label: string, id = `a-${label}`) => hookAgent({ id, provider: 'opencode-team', metadata: { team: { id: 'Guess', label } } });
const dir = (patterns: string[], id = 'req_1') => ({ id, provider: 'opencode', name: 'external_directory', kind: 'tool', input: { patterns }, description: `Scope: ${patterns.join(', ')}` }) as never;
const verdictOf = async (label: string, request: never, id?: string) => (await policy.onPermission(h.paseo.api, agent(label, id), request))?.action;
const waiting = (label: string, ...requests: unknown[]) => { (h.paseo.agents.get(`a-${label}`) ?? h.paseo.addAgent(`a-${label}`)).pendingPermissions = requests as never; };
const conversation = (...entries: Array<{ type: 'user_message' | 'assistant_message'; text: string; messageId?: string }>) => { (h.paseo.agents.get('a-orchestrator') ?? h.paseo.addAgent('a-orchestrator')).timeline = entries; };
const run = (input: Record<string, unknown>) => {
  const t = permissionTool(h.store, approvals);
  const context: AgentToolContext = { agent: hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } }), paseo: h.paseo.api, signal: new AbortController().signal };
  return t.execute(t.input.parse(input), context);
};
const askOf = async (member: string, requestId?: string) => JSON.parse((await run({ member, ...(requestId ? { requestId } : {}) })).text!).asked as { ref: string; question: string };
const ask = (text: string) => ({ type: 'assistant_message' as const, text });
const said = (text: string, messageId: string) => ({ type: 'user_message' as const, text, messageId });

describe('the charter repo and the worktrees beside it are the member\'s (a charter that names its repos only in its rules)', () => {
  beforeEach(() => { h.cleanup(); rmSync(base, { recursive: true, force: true }); setUp(''); h.store.update('guess', t => { t.charter!.rules = `Rules.\nRepos: agent-teams at ${repo}, iterm-mcp at ${join(base, 'projects', 'iterm-mcp')}.\nOther line.`; }); });

  test('the main checkout and its subfolders, a worktree the member made under the repo\'s worktree folder (it need not exist yet), and the git folder are allowed', async () => {
    for (const path of [`${repo}/*`, `${repo}/packages/plugin/*`, `${repo}/.git/worktrees/x/*`, `${home}/coder-1/*`, `${home}/coder-1/packages/plugin/*`, `${home}/coder-1-review/*`, `${home}/brand-new/*`, `${home}/*`]) {
      expect(await verdictOf('coder-1', dir([path])), path).toBe('allow');
    }
    expect(h.paseo.sends).toHaveLength(0);
  });

  test('another member\'s worktree in that folder, recorded or not, still asks; a path outside every root asks', async () => {
    for (const path of [`${home}/coder-2-notify/*`, `${home}/coder-2/*`, `${other}/*`, `${base}/projects/*`]) {
      expect(await verdictOf('coder-1', dir([path])), path).toBe('user');
    }
    expect(await verdictOf('coder-2', dir([`${home}/coder-2-notify/src/*`]))).toBe('allow');
  });

  test('a path in the rules that is no git checkout is no root', () => {
    const team = h.team();
    expect(repoPathsOf(team, team.members.find(m => m.label === 'coder-1')!)).toEqual([repo]);
    expect(ownRoots(team, team.members.find(m => m.label === 'coder-1')!, h.store.folder('guess'))).toContain(home);
    expect(worktreeHomes([repo, other])).toEqual([home]);
  });
});

describe('what the user allowed is remembered for the member: the folder and everything under it', () => {
  const allowFolder = async (path: string, requestId = 'req_f') => {
    waiting('coder-1', dir([path], requestId));
    const asked = await askOf('coder-1', requestId);
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said('yes', `m-${requestId}`));
    return { asked, result: await run({ member: 'coder-1', answer: 'allow', ref: asked.ref, requestId }) };
  };

  test('the question says what the yes covers; after it, the same folder, a subfolder and a deeper one are not asked again', async () => {
    expect(await verdictOf('coder-1', dir([`${other}/*`]))).toBe('user');
    const { asked, result } = await allowFolder(`${other}/*`);
    expect(asked.question).toContain('Scope: this folder and everything under it, for coder-1, always (saved for it');
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.text!).answered.answered).toHaveLength(1);
    expect(folderGrantsOf(h.team(), 'coder-1')).toEqual([other]);
    h.paseo.sends.length = 0;
    for (const path of [`${other}/*`, `${other}/deep/*`, `${other}/deep/er/file.ts`, other]) expect(await verdictOf('coder-1', dir([path], `again-${path}`)), path).toBe('allow');
    expect(h.paseo.sends).toHaveLength(0);
  });

  test('only that folder, for that member: a sibling, the parent and another member still ask', async () => {
    await allowFolder(`${other}/deep/*`);
    expect(await verdictOf('coder-1', dir([`${other}/*`]))).toBe('user');
    expect(await verdictOf('coder-1', dir([`${other}/deeper/*`]))).toBe('user');
    expect(await verdictOf('coder-2', dir([`${other}/deep/*`]))).toBe('user');
    expect(await verdictOf('coder-1', dir([`${other}/deep/../*`]))).toBe('user');
  });

  test('C6: the grant belongs to the member, so a replaced agent repeats the allowed request with no ask', async () => {
    await allowFolder(`${other}/deep/*`);
    h.paseo.sends.length = 0;
    h.store.update('guess', t => { t.members.find(m => m.label === 'coder-1')!.agentId = 'a-new-coder-1'; });
    expect(await verdictOf('coder-1', dir([`${other}/deep/*`], 'again'), 'a-new-coder-1')).toBe('allow');
    expect(await verdictOf('coder-1', dir([`${other}/deep/er/x`], 'again2'), 'a-new-coder-1')).toBe('allow');
    expect(h.paseo.sends).toHaveLength(0);
  });

  test('a link out of the granted folder is not under it', async () => {
    symlinkSync(realpathSync(tmpdir()), join(other, 'deep', 'link'));
    await allowFolder(`${other}/deep/*`);
    expect(await verdictOf('coder-1', dir([`${other}/deep/link/*`]))).toBe('user');
  });

  test('a request of the same member that waits inside the folder is answered with the yes, one that waits elsewhere is not', async () => {
    waiting('coder-1', dir([`${other}/*`], 'req_a'), dir([`${other}/deep/er/*`], 'req_b'), dir([`${base}/projects/*`], 'req_c'));
    const asked = await askOf('coder-1', 'req_a');
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said('yes', 'm-a'));
    const result = await run({ member: 'coder-1', answer: 'allow', ref: asked.ref, requestId: 'req_a' });
    expect(JSON.parse(result.text!).answered.answered).toHaveLength(2);
    expect(h.paseo.permissionResponses.map(r => r.requestId).sort()).toEqual(['req_a', 'req_b']);
  });

  test('a peer\'s worktree still asks until the user allows it; a request that names no plain path is allowed once and remembers nothing', async () => {
    expect(await verdictOf('coder-1', dir([`${home}/coder-2-notify/*`]))).toBe('user');
    waiting('coder-1', dir([`${other}/*/x`], 'req_g'));
    const asked = await askOf('coder-1', 'req_g');
    expect(asked.question).toContain('Scope: this one request only.');
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said('yes', 'm-g'));
    expect((await run({ member: 'coder-1', answer: 'allow', ref: asked.ref, requestId: 'req_g' })).isError).toBeUndefined();
    expect(h.team().folderGrants).toBeUndefined();
  });

  test('a batch yes records the folder grants too, and a yes that names one member allows that member\'s requests only', async () => {
    waiting('coder-1', dir([`${other}/*`], 'req_1'));
    waiting('coder-2', dir([`${base}/projects/*`], 'req_2'));
    const asked = JSON.parse((await run({ member: 'all' })).text!).asked as { ref: string; question: string };
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said('yes approve coder 1', 'm-batch'));
    const result = await run({ member: 'all', answer: 'allow', ref: asked.ref });
    expect(result.isError).toBeUndefined();
    expect(h.paseo.permissionResponses.map(r => `${r.agentId}:${r.requestId}`)).toEqual(['a-coder-1:req_1']);
    expect(folderGrantsOf(h.team(), 'coder-1')).toEqual([other]);
    expect(folderGrantsOf(h.team(), 'coder-2')).toEqual([]);
  });

  test('a batch yes that names only a member the question does not list allows nothing', async () => {
    waiting('coder-1', dir([`${other}/*`], 'req_1'));
    waiting('coder-2', dir([`${base}/projects/*`], 'req_2'));
    waiting('comm');
    const asked = JSON.parse((await run({ member: 'all' })).text!).asked as { ref: string; question: string };
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said('yes approve comm', 'm-wrong'));
    expect((await run({ member: 'all', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
  });

  test('"yes approve all of them", "approve all" and a yes after the orchestrator answered a question of the user\'s all allow the batch', async () => {
    for (const [n, reply] of ['yes approve all of them', 'approve all'].entries()) {
      waiting('coder-1', dir([`${other}/*`], `req_${n}`));
      const asked = JSON.parse((await run({ member: 'all' })).text!).asked as { ref: string; question: string };
      conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said(reply, `m-all-${n}`));
      expect((await run({ member: 'all', answer: 'allow', ref: asked.ref })).isError, reply).toBeUndefined();
    }
  });
});

describe('C3: what counts as the later yes while the requests wait', () => {
  const askedOnce = async () => {
    waiting('coder-1', dir([`${other}/*`], 'req_1'));
    return JSON.parse((await run({ member: 'all' })).text!).asked as { ref: string; question: string };
  };
  const answer = async (asked: { ref: string }) => (await run({ member: 'all', answer: 'allow', ref: asked.ref })).isError;

  test.each(['ok year-end reporting is important', 'ok yesterday was fine', 'ok allowance is low'])('a neutral remark that starts with a yes word is not a yes: %s', text => expect(replyKind(text)).toBe('other'));
  test.each(['ok yea', 'ok yes', 'ok approve'])('ok followed by a whole yes word is a yes: %s', text => expect(replyKind(text)).toBe('yes'));
  test.each(['ok thanks', 'okay got it', 'ok, I see', 'ok so what does it do'])('an acknowledgment or a remark does not allow: %s', async reply => {
    const asked = await askedOnce();
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said(reply, 'm-ack'));
    expect(await answer(asked)).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('an answer of the orchestrator\'s in between that only quotes a question does not end the question: the yes still allows', async () => {
    const asked = await askedOnce();
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said('what does coder-1 want?', 'm-q'), ask('You asked "what does coder-1 want?": a folder outside its own.'), said('yes', 'm-late'));
    expect(await answer(asked)).toBeUndefined();
    expect(h.paseo.permissionResponses.length).toBe(1);
  });

  test('a new question of the orchestrator\'s (a different one, with a question mark) is not answered by a yes to the old one', async () => {
    const asked = await askedOnce();
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), ask('Should I also remove the old worktree?'), said('yes', 'm-other'));
    expect(await answer(asked)).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('a remark first, then a no: it stays a no (the clear yes and "approve all" are accepted in the tests above)', async () => {
    const asked = await askedOnce();
    conversation({ type: 'user_message', text: 'go' }, ask(asked.question), said('what is this?', 'm-what'), said('no', 'm-no'));
    expect((await run({ member: 'all', answer: 'deny' })).isError).toBeUndefined();
    expect(h.paseo.permissionResponses.map(r => (r.response as { behavior: string }).behavior)).toEqual(['deny']);
  });
});

describe('the temp folder of an agent that runs in another process', () => {
  test('two spellings of one folder are one: /var and /private/var, a TMPDIR that is a link, and /tmp', () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-flow-')));
    const link = `${real}-link`;
    symlinkSync(real, link);
    try {
      expect(tempBases(link)).toEqual([real]);
      const previous = process.env.TMPDIR;
      process.env.TMPDIR = link;
      try {
        const bases = tempBases();
        expect(bases).toContain(real);
        expect(bases).toContain(realpathSync(tmpdir()));
        expect(bases.every(b => b === realpathSync(b))).toBe(true);
      } finally {
        if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
      }
    } finally {
      rmSync(link, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe('how a reply reads', () => {
  test.each(['yes', 'yea', 'Yea.', 'yup', 'sure', 'okay', 'allowed', 'yea approve all of them', 'Yes, approve all of them', 'approve all', 'yes approve coder-1', 'ok go ahead', 'Approved.', 'y', 'yes please'])('a yes: %s', text => expect(replyKind(text)).toBe('yes'));
  test.each(['no', 'No, do not.', "don't", 'deny it', 'cancel'])('a no: %s', text => expect(replyKind(text)).toBe('no'));
  test.each(['ok go ahead', 'ok yes', 'ok', 'okay.', 'sure', 'yes thanks', 'yes please', 'yes approve coder-1'])('still a yes: %s', text => expect(replyKind(text)).toBe('yes'));
  test.each(['ok thanks', 'ok, I see', 'okay got it', 'ok cool', 'ok so what does it do', 'yes. what is coder-1 doing', 'yes how does this work', 'sure show me first', 'thanks'])('an acknowledgment or a remark is not a yes: %s', text => expect(replyKind(text)).toBe('other'));
  test.each(['yes but only reads', 'what is this for?', 'wait', 'maybe', 'yes tomorrow', 'approve what?', 'looks good', 'yes ' + 'x'.repeat(200)])('neither: %s', text => expect(replyKind(text)).toBe('other'));
  test('the members a reply names: longest label first, a label with a space or without its dash, never inside another word', () => {
    const labels = ['coder-1', 'coder-12', 'coder', 'comm', 'reviewer-claude'];
    expect(mentioned('yes approve coder 1', labels)).toEqual(['coder-1']);
    expect(mentioned('approve coder-12 and coder1', labels)).toEqual(['coder-12', 'coder-1']);
    expect(mentioned('approve the command', labels)).toEqual([]);
    expect(mentioned('yes approve reviewer-claude', labels)).toEqual(['reviewer-claude']);
    expect(mentioned('yes approve all of them', labels)).toEqual([]);
  });
});
