// G24 C1/C6: one Permissions control for outside actions. A consent is the user's yes, once, to a kind of action (a merge, a GitHub write, a
// post to a service); it is recorded only from the user's yes to the question, stands for every later action of that kind in supervised and
// automatic, and is ignored in manual. A reviewer never merges or posts.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import type { ApprovalMode } from '../../server/model';
import { Approvals, permissionTool } from '../../server/team/approvals';
import { PermissionPolicy } from '../../server/team/permissions';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let policy: PermissionPolicy;
let approvals: Approvals;

const shell = (command: string, id = 'req_1') => ({ id, provider: 'opencode', name: 'shell', kind: 'tool', input: { command }, title: `Run ${command}` }) as never;
const hook = (label: string) => hookAgent({ id: `a-${label}`, provider: 'opencode-team', metadata: { team: { id: 'Guess', label } } });
const waiting = (label: string, ...requests: unknown[]) => { (h.paseo.agents.get(`a-${label}`) ?? h.paseo.addAgent(`a-${label}`)).pendingPermissions = requests as never; };
const conversation = (...entries: Array<{ type: 'user_message' | 'assistant_message'; text: string; messageId?: string }>) => { (h.paseo.agents.get('a-orchestrator') ?? h.paseo.addAgent('a-orchestrator')).timeline = entries; };
const run = (input: Record<string, unknown>) => {
  const t = permissionTool(h.store, approvals);
  const context: AgentToolContext = { agent: hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } }), paseo: h.paseo.api, signal: new AbortController().signal };
  return t.execute(t.input.parse(input), context);
};
const setMode = (approval: ApprovalMode, extra: Record<string, unknown> = {}) => h.store.update('guess', team => { team.charter = { ...charter([member('coder-1'), member('rev', { kind: 'reviewer' })]), approval, externalTools: ['slack', 'atlassian'], ...extra } as never; });
const verdictOf = async (label: string, command: string, id = 'req_x') => (await policy.onPermission(h.paseo.api, hook(label), shell(command, id)))?.action;

beforeEach(() => {
  h = harness(['coder-1', 'rev'], [member('coder-1'), member('rev', { kind: 'reviewer' })]);
  policy = new PermissionPolicy({ store: h.store, notices: new NoticeBox(), log: () => {} });
  approvals = new Approvals({ store: h.store, released: (teamId, label) => policy.release(teamId, label) });
});
afterEach(() => h.cleanup());

const MERGE = 'gh pr merge 7 -R o/r --squash';
const COMMENT = 'gh pr comment 7 -R o/r --body thanks';

async function userSaysYes(label: string, command: string) {
  waiting(label, shell(command));
  const asked = JSON.parse((await run({ member: label })).text!).asked as { ref: string; question: string };
  conversation({ type: 'user_message', text: 'ok' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'yes', messageId: 'm-yes' });
  return { asked, result: await run({ member: label, answer: 'allow', ref: asked.ref }) };
}

describe('supervised: a first outside action asks, the yes stands for every later one of its kind (C1)', () => {
  beforeEach(() => setMode('supervised'));

  test('a coder\'s merge and a GitHub comment ask the user first', async () => {
    expect(await verdictOf('coder-1', MERGE)).toBe('user');
    expect(await verdictOf('coder-1', COMMENT, 'req_2')).toBe('user');
  });

  test('the question says the yes stands, and the user\'s yes records the consent with its anchor', async () => {
    const { asked, result } = await userSaysYes('coder-1', MERGE);
    expect(asked.question).toContain('your standing consent to every later merge of a pull request');
    expect(result.isError).toBeUndefined();
    expect(h.team().consents).toEqual([expect.objectContaining({ kind: 'merge', anchor: 'm-yes', via: 'answer' })]);
  });

  test('after it, every merge goes through with no question, a stacked-PR merge-async included; a comment still asks (its own kind)', async () => {
    await userSaysYes('coder-1', MERGE);
    h.paseo.sends.length = 0;
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R o/r --merge', 'r2')).toBe('allow');
    expect(await verdictOf('coder-1', 'ateam pr-merge o/r 10', 'r3')).toBe('allow');
    expect(await verdictOf('coder-1', 'gh api -X PUT repos/o/r/pulls/11/merge-async', 'r4')).toBe('allow');
    expect(await verdictOf('coder-1', COMMENT, 'r5')).toBe('user');
    expect(h.paseo.sends.filter(s => s.text.includes('merge')).length).toBe(0);
  });

  test('the same for a GitHub write: one yes, then comments, reviews and issues go through', async () => {
    await userSaysYes('coder-1', COMMENT);
    expect(h.team().consents).toEqual([expect.objectContaining({ kind: 'github-write' })]);
    expect(await verdictOf('coder-1', 'gh issue comment 3 -R o/r --body x', 'r2')).toBe('allow');
    expect(await verdictOf('coder-1', MERGE, 'r3')).toBe('user');
  });

  test('a reviewer never merges or posts, consent or no consent (the merge and the post are the coder\'s)', async () => {
    await userSaysYes('coder-1', MERGE);
    await userSaysYes('coder-1', COMMENT);
    expect(await verdictOf('rev', MERGE, 'r2')).toBe('deny');
    expect(await verdictOf('rev', 'ateam pr-merge o/r 7', 'r3')).toBe('deny');
    expect(await verdictOf('rev', 'gh api -X PUT repos/o/r/pulls/7/merge-async', 'r4')).toBe('deny');
    expect(await verdictOf('rev', COMMENT, 'r5')).toBe('deny');
  });

  test('a consent is not recorded from a denial, and not from a member\'s own say-so', async () => {
    waiting('coder-1', shell(MERGE));
    const asked = JSON.parse((await run({ member: 'coder-1' })).text!).asked as { ref: string; question: string };
    conversation({ type: 'user_message', text: 'ok' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'no', messageId: 'm-no' });
    await run({ member: 'coder-1', answer: 'deny', ref: asked.ref });
    expect(h.team().consents).toBeUndefined();
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R o/r', 'r2')).toBe('user');
  });
});

describe('manual and automatic', () => {
  test('manual asks every time, and ignores a consent already held', async () => {
    setMode('supervised');
    await userSaysYes('coder-1', MERGE);
    setMode('manual');
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R o/r', 'r2')).toBe('user');
  });

  test('a yes given in manual is not recorded as a consent', async () => {
    setMode('manual');
    await userSaysYes('coder-1', MERGE);
    expect(h.team().consents).toBeUndefined();
  });

  test('automatic merges with no question; a comment still asks unless the charter\'s destination and external: auto allow it', async () => {
    setMode('autopilot');
    expect(await verdictOf('coder-1', MERGE)).toBe('allow');
    expect(await verdictOf('coder-1', COMMENT, 'r2')).toBe('user');
  });
});

describe('scope (C6): a consent covers the destinations the user approved and nothing else', () => {
  test('a GitHub destination with a repo keeps a consent, and automatic, to that repo', async () => {
    setMode('supervised', { destinations: { github: { repo: 'o/r' } } });
    await userSaysYes('coder-1', MERGE);
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R o/r', 'r2')).toBe('allow');
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R other/repo', 'r3')).toBe('user');
    expect(await verdictOf('coder-1', 'gh api -X PUT repos/other/repo/pulls/9/merge-async', 'r4')).toBe('user');
    setMode('autopilot', { destinations: { github: { repo: 'o/r' } } });
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R other/repo', 'r5')).toBe('user');
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R o/r', 'r6')).toBe('allow');
  });

  test('a consent to GitHub is no consent to Slack or Atlassian: a post there asks, as without a destination', async () => {
    setMode('supervised');
    await userSaysYes('coder-1', COMMENT);
    const post = { id: 'p1', provider: 'opencode', name: 'slack_slack_send_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_send_message' } } as never;
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), post))?.action).toBe('user');
  });

  test('a member\'s outside post is no longer refused outright: it asks like anyone\'s', async () => {
    setMode('supervised');
    const post = { id: 'p1', provider: 'opencode', name: 'slack_slack_send_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_send_message' } } as never;
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), post))?.action).toBe('user');
  });
});

describe('scope (C6), blockers of the review: one-time host yes, the call\'s own destination, an unresolved repo', () => {
  const slackPost = (channel: string, id: string) => ({ id, provider: 'opencode', name: 'slack_slack_send_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_send_message' }, input: { channel_id: channel } }) as never;

  test('a yes given in the host to one merge stays that merge: it is no standing consent', async () => {
    setMode('supervised');
    const agent = hookAgent({ id: 'a-coder-1', provider: 'opencode-team', metadata: { team: { id: 'Guess', label: 'coder-1' } } });
    expect(await verdictOf('coder-1', MERGE)).toBe('user');
    await policy.onResolved(agent as never, 'req_1', { behavior: 'allow', selectedActionId: 'once' } as never);
    expect(h.team().consents).toBeUndefined();
    expect(await verdictOf('coder-1', 'gh pr merge 9 -R o/r', 'r2')).toBe('user');
  });

  test('a Slack destination with channels covers those channels only; a call that names no channel is not covered', async () => {
    setMode('supervised', { destinations: { slack: { channels: ['#eng'] } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'external:slack', grantedAt: 'now', anchor: 'a', via: 'answer' }]; });
    setMode('autopilot', { destinations: { slack: { channels: ['#eng'] } }, external: 'auto' });
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), slackPost('eng', 'p1')))?.action).toBe('allow');
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), slackPost('general', 'p2')))?.action).toBe('user');
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), { ...(slackPost('x', 'p3') as object), input: {} } as never))?.action).toBe('user');
  });

  test('with a repo restriction, a command that names no repository asks, in supervised and in automatic', async () => {
    setMode('supervised', { destinations: { github: { repo: 'o/r' } } });
    await userSaysYes('coder-1', MERGE);
    expect(await verdictOf('coder-1', 'gh pr merge 9', 'r2')).toBe('user');
    setMode('autopilot', { destinations: { github: { repo: 'o/r' } } });
    expect(await verdictOf('coder-1', 'gh pr merge 9', 'r3')).toBe('user');
  });

  test('a chain of merges or writes in one line is covered by no consent: it asks, whatever the repository or the order', async () => {
    setMode('supervised', { destinations: { github: { repo: 'o/r' } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'merge', grantedAt: 'now', anchor: 'a', via: 'answer' }, { kind: 'github-write', grantedAt: 'now', anchor: 'a', via: 'answer' }]; });
    expect(await verdictOf('coder-1', 'gh pr merge 5 -R o/r', 'c0')).toBe('allow');
    for (const [i, command] of ['gh pr merge 5 -R o/r && gh pr comment 5 -b hi', 'gh pr merge 5 -R o/r; gh issue create -t x -R o/r', 'gh pr comment 5 -b hi -R o/r && gh pr merge 5 -R o/r', 'gh pr merge 5 -R o/r && gh pr merge 6 -R evil/x', 'gh pr comment 5 -R o/r -b hi && gh pr comment 6 -R evil/x -b hi', 'gh pr merge 5 -R o/r & gh pr comment 5 -b hi', 'gh pr merge 5 -R o/r $(gh pr comment 5 -b hi)', 'gh pr merge 5 -R o/r `gh pr comment 5 -b hi`', 'gh pr comment 5 -R o/r -b hi & gh pr comment 6 -R evil/x -b hi', '(gh pr merge 5 -R o/r; gh pr merge 6 -R evil/x)'].entries()) {
      expect(await verdictOf('coder-1', command, `c${i + 1}`)).toBe('user');
    }
    setMode('autopilot', { destinations: { github: { repo: 'o/r' } } });
    expect(await verdictOf('coder-1', 'gh pr merge 5 -R o/r && gh pr merge 6 -R evil/x', 'c9')).toBe('user');
  });

  test('a Jira destination with a site covers that site only, whichever the project', async () => {
    setMode('supervised', { destinations: { jira: { site: 'acme.atlassian.net', project: 'ENG' } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'external:atlassian', grantedAt: 'now', anchor: 'a', via: 'answer' }]; });
    const issue = (input: Record<string, string>, id: string) => ({ id, provider: 'opencode', name: 'atlassian_createJiraIssue', kind: 'tool', mcp: { server: 'atlassian', tool: 'createJiraIssue' }, input }) as never;
    const ask = async (input: Record<string, string>, id: string) => (await policy.onPermission(h.paseo.api, hook('coder-1'), issue(input, id)))?.action;
    expect(await ask({ cloudId: 'acme.atlassian.net', projectKey: 'ENG' }, 'j1')).toBe('allow');
    expect(await ask({ cloudId: 'other.atlassian.net', projectKey: 'ENG' }, 'j2')).toBe('user');
    expect(await ask({ projectKey: 'ENG' }, 'j3')).toBe('user');
  });

  test('the repository is the command\'s own: a link or -R inside a comment\'s text is not its destination', async () => {
    setMode('supervised', { destinations: { github: { repo: 'o/r' } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'github-write', grantedAt: 'now', anchor: 'a', via: 'answer' }]; });
    expect(await verdictOf('coder-1', 'gh pr comment 5 -R o/r -b "see https://github.com/x/y/pull/3"', 'g0')).toBe('allow');
    for (const [i, command] of ['gh pr comment 5 -b "see https://github.com/o/r/pull/3"', 'gh pr comment 5 --body="fixes -R o/r"', "gh pr comment 5 -b 'repos/o/r/pulls/3'", 'gh pr comment 5 --body https://github.com/o/r/pull/3'].entries()) {
      expect(await verdictOf('coder-1', command, `g${i + 1}`)).toBe('user');
    }
  });

  test('the repository comes from the gh part of the command only, never from an echo before it or from the title', async () => {
    setMode('supervised', { destinations: { github: { repo: 'o/r' } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'github-write', grantedAt: 'now', anchor: 'a', via: 'answer' }, { kind: 'merge', grantedAt: 'now', anchor: 'a', via: 'answer' }]; });
    expect(await verdictOf('coder-1', 'echo -R o/r; gh pr comment 5 -b hi', 'e1')).toBe('user');
    expect(await verdictOf('coder-1', 'echo https://github.com/o/r/pull/1 && gh pr merge 5', 'e2')).toBe('user');
    const titled = { id: 'e3', provider: 'opencode', name: 'shell', kind: 'tool', input: { command: 'gh pr comment 5 -b hi' }, title: 'Run gh pr comment 5 -R o/r' } as never;
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), titled))?.action).toBe('user');
  });

  test('an opencode merge arrives with a description and no command: it is still a merge (gated, reviewer-denied), and a repository restriction asks', async () => {
    const merge = (id: string) => ({ id, provider: 'opencode', name: 'shell', kind: 'tool', description: 'gh pr merge 7 -R o/r --squash' }) as never;
    setMode('supervised');
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), merge('o1')))?.action).toBe('user');
    expect((await policy.onPermission(h.paseo.api, hook('rev'), merge('o2')))?.action).toBe('deny');
    h.store.update('guess', team => { team.consents = [{ kind: 'merge', grantedAt: 'now', anchor: 'a', via: 'answer' }]; });
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), merge('o3')))?.action).toBe('allow');
    setMode('supervised', { destinations: { github: { repo: 'o/r' } } });
    expect((await policy.onPermission(h.paseo.api, hook('coder-1'), merge('o4')))?.action).toBe('user');
  });
});

