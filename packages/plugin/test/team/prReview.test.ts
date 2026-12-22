import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { afterEach, describe, expect, test } from 'vitest';
import type { ApprovalMode } from '../../server/model';
import { Identity } from '../../server/team/identity';
import { equivalenceKey, grantableAction, persistsAllow } from '../../server/team/actionGrants';
import { classifyForMember, decide, DEFAULT_RULES, type PolicyProvider, type PolicyRequest } from '../../server/team/policy';
import { PermissionPolicy } from '../../server/team/permissions';
import { buildTeamPrompt } from '../../server/team/prompt';
import { MAX_BODY, prReviewTool, type RunGh } from '../../server/team/prReview';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const REPO_ARGS = ['pr', 'review'];
const setUp = (opts: { gate?: object | null; alwaysOn?: boolean; ok?: boolean } = {}) => {
  const members = [member('coder-1'), member('rev', { kind: 'reviewer' }), member('reviewer-x'), member('comm', { kind: 'communicator' })];
  h = harness(['coder-1', 'rev', 'reviewer-x', 'comm'], members);
  h.store.update('guess', team => {
    team.charter = charter(members);
    if (opts.alwaysOn !== false) team.alwaysOn = { dailyBudget: 5, since: '2026-12-22T00:00:00Z', budgetCounts: 'all' } as never;
  });
  if (opts.gate !== null) writeFileSync(join(h.store.folder('guess'), 'gate.json'), JSON.stringify(opts.gate ?? { repos: ['acme/mono', 'acme/k8s'] }));
  const calls: string[][] = [];
  const run: RunGh = async args => { calls.push(args); return opts.ok === false ? { ok: false, text: 'GraphQL: Can not approve your own pull request' } : { ok: true, text: 'https://github.com/acme/mono/pull/7#pullrequestreview-1' }; };
  const tool = prReviewTool(new Identity({ store: h.store }), { run, folder: id => h.store.folder(id) });
  const callAs = async (label: string, input: Record<string, unknown>, unparsed = false) => {
    const agent = hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
    const context: AgentToolContext = { agent, paseo: h.paseo.api, signal: new AbortController().signal };
    return tool.execute((unparsed ? input : tool.input.parse(input)) as never, context);
  };
  return { calls, callAs, tool };
};

describe('pr_review: the reviewer of an always-on PR-review team posts a short verdict in a repository its gate watches, and nothing else', () => {
  test.each([
    [{ pr: 7, repo: 'acme/mono', event: 'approve', body: 'looks good' }, ['--approve', '--body', 'looks good']],
    [{ pr: 7, repo: 'acme/mono', event: 'request_changes', body: 'needs a test' }, ['--request-changes', '--body', 'needs a test']],
    [{ pr: 7, repo: 'acme/mono', event: 'comment', body: 'a note' }, ['--comment', '--body', 'a note']],
    [{ pr: 7, repo: 'ACME/Mono', event: 'approve', body: '' }, ['--approve']],
  ])('%j posts one gh pr review in that repository', async (input, tail) => {
    const { calls, callAs } = setUp();
    for (const label of ['rev', 'reviewer-x']) {
      calls.length = 0;
      const result = await callAs(label, input);
      expect(result.isError, label).toBeUndefined();
      expect(calls).toEqual([[...REPO_ARGS, '7', '-R', `github.com/${input.repo}`, ...tail]]);
    }
  });

  test('the repository is always named, so what the user is asked to allow is the repository that gets the post', async () => {
    const { calls, tool, callAs } = setUp({ gate: { repos: ['acme/mono'] } });
    expect(tool.input.safeParse({ pr: 7, event: 'comment', body: 'x' }).success).toBe(false);
    expect(await callAs('rev', { pr: 7, repo: ' ', event: 'comment', body: 'x' }, true)).toMatchObject({ isError: true });
    expect(calls).toEqual([]);
  });

  test('a repository the gate does not watch, or a malformed one, is refused and nothing runs', async () => {
    const { calls, callAs } = setUp();
    for (const repo of ['someone/else', 'acme/mono --repo x', 'acme', '../x/y', 'BenjixD/agent-teams']) {
      expect(await callAs('rev', { pr: 7, repo, event: 'approve', body: 'x' }), repo).toMatchObject({ isError: true, text: expect.stringContaining('not a repository this team') });
    }
    expect(calls).toEqual([]);
  });

  test('a repository name too long to read in the question is refused by the schema', () => {
    const { tool } = setUp();
    expect(tool.input.safeParse({ pr: 7, repo: `acme/${'m'.repeat(100)}`, event: 'approve', body: '' }).success).toBe(false);
  });

  test('the text is one argument whatever it holds', async () => {
    const { calls, callAs } = setUp();
    const body = '--approve; gh pr merge 7 $(rm -rf ~)\n`x`';
    await callAs('rev', { pr: 7, repo: 'acme/mono', event: 'comment', body, R: 'x' });
    expect(calls).toEqual([[...REPO_ARGS, '7', '-R', 'github.com/acme/mono', '--comment', '--body', body]]);
  });

  test('the posted text is capped: at most 3 lines and 400 characters, whatever the event; a whole review is refused and nothing runs', async () => {
    const { calls, tool, callAs } = setUp();
    expect(tool.input.safeParse({ pr: 7, repo: 'acme/mono', event: 'comment', body: 'x'.repeat(MAX_BODY) }).success).toBe(true);
    for (const event of ['approve', 'request_changes', 'comment']) {
      expect(tool.input.safeParse({ pr: 7, repo: 'acme/mono', event, body: 'x'.repeat(MAX_BODY + 1) }).success, event).toBe(false);
      expect(await callAs('rev', { pr: 7, repo: 'acme/mono', event, body: 'a\nb\nc\nd' }, true), event).toMatchObject({ isError: true, text: expect.stringContaining('at most 3 lines') });
    }
    for (const body of ['a\n\nb\nc', 'a\rb\rc\rd', 'a\u2028b\u2028c\u2028d']) {
      expect(tool.input.safeParse({ pr: 7, repo: 'acme/mono', event: 'comment', body }).success, JSON.stringify(body)).toBe(false);
      expect(await callAs('rev', { pr: 7, repo: 'acme/mono', event: 'comment', body }, true), JSON.stringify(body)).toMatchObject({ isError: true, text: expect.stringContaining('at most 3 lines') });
    }
    expect(await callAs('rev', { pr: 7, repo: 'acme/mono', event: 'comment', body: '  ' + 'x'.repeat(MAX_BODY + 1) }, true)).toMatchObject({ isError: true, text: expect.stringContaining('at most 400 characters') });
    expect((await callAs('rev', { pr: 7, repo: 'acme/mono', event: 'request_changes', body: '\na\nb\nc\n' })).isError).toBeUndefined();
    expect(calls).toEqual([[...REPO_ARGS, '7', '-R', 'github.com/acme/mono', '--request-changes', '--body', 'a\nb\nc']]);
  });

  test('an input that is not an approve, request_changes or comment on a positive integer is refused before anything runs', () => {
    const { tool } = setUp();
    for (const bad of [{ pr: 0, event: 'approve', body: '' }, { pr: -1, event: 'approve', body: '' }, { pr: 1.5, event: 'approve', body: '' }, { pr: '7', event: 'approve', body: '' }, { pr: 7, event: 'merge', body: 'x' }, { pr: 7, event: 'approve' }]) {
      expect(tool.input.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  test('a request for changes or a comment needs text', async () => {
    const { calls, callAs } = setUp();
    for (const event of ['request_changes', 'comment']) expect(await callAs('rev', { pr: 7, repo: 'acme/mono', event, body: '  ' })).toMatchObject({ isError: true, text: expect.stringContaining('needs body text') });
    expect(calls).toEqual([]);
  });

  test('only a reviewer: a coder, the communicator, the orchestrator and a stranger are refused, and nothing runs', async () => {
    const { calls, callAs } = setUp();
    for (const label of ['coder-1', 'comm', 'orchestrator', 'nobody']) {
      expect(await callAs(label, { pr: 7, repo: 'acme/mono', event: 'approve', body: 'x' }), label).toMatchObject({ isError: true });
    }
    expect(calls).toEqual([]);
  });

  test('only on an always-on team with a PR gate: a team reviewer is told its verdict stays in the reports; no gate, or no repository, is refused', async () => {
    for (const opts of [{ alwaysOn: false }, { gate: null }, { gate: { repos: [] } }] as const) {
      const { calls, callAs } = setUp(opts);
      expect(await callAs('rev', { pr: 7, repo: 'acme/mono', event: 'approve', body: 'x' }), JSON.stringify(opts)).toMatchObject({ isError: true, text: expect.stringContaining('stay in its reports') });
      expect(calls).toEqual([]);
      h.cleanup();
    }
  });

  test('a failure of gh is an error result with its reason, not an exception', async () => {
    const { callAs } = setUp({ ok: false });
    expect(await callAs('rev', { pr: 7, repo: 'acme/mono', event: 'approve', body: '' })).toMatchObject({ isError: true, text: expect.stringContaining('Can not approve your own pull request') });
  });
});

describe('the policy around pr_review: raw gh posts stay denied, merges stay the coder\'s, and manual still asks', () => {
  const rules = (approval: ApprovalMode) => ({ ...DEFAULT_RULES, approval });
  const shell = (command: string, provider: PolicyProvider): PolicyRequest =>
    provider === 'opencode' ? { name: 'shell', kind: 'tool', input: { command } } : provider === 'claude' ? { name: 'Bash', kind: 'tool', input: { command } } : { name: 'CodexBash', kind: 'tool', input: { command: `/bin/zsh -lc ${JSON.stringify(command)}` } };
  const providers: PolicyProvider[] = ['opencode', 'claude', 'codex'];

  test('a reviewer\'s own gh pr review and gh pr comment are denied as for any member', () => {
    for (const provider of providers) {
      for (const command of ['gh pr review 7 -R BenjixD/agent-teams --approve', 'gh pr comment 7 -R BenjixD/agent-teams --body x']) {
        for (const reviewer of [true, false]) {
          const verdict = decide(shell(command, provider), { provider, policyClass: 'member', ...(reviewer ? { reviewer } : {}) }, rules('autopilot'));
          expect([verdict.action, verdict.class.kind], `${provider} ${command}`).toEqual(['deny', 'gh-write']);
        }
      }
    }
  });

  test('a reviewer is denied gh pr merge in every mode; a coder is not', () => {
    for (const provider of providers) {
      for (const approval of ['autopilot', 'supervised'] as ApprovalMode[]) {
        for (const command of ['gh pr merge 7 --squash', 'bash -c "gh pr merge 7"']) {
          expect(decide(shell(command, provider), { provider, policyClass: 'member', reviewer: true }, rules(approval)).action, `${provider} ${command}`).toBe('deny');
          expect(decide(shell(command, provider), { provider, policyClass: 'member' }, rules(approval)).action).toBe('allow');
        }
      }
    }
  });

  test('a call of pr_review is the user\'s to answer (they see the text) unless autopilot; Slack and Jira are unchanged', () => {
    const call: PolicyRequest = { name: 'paseo_pr_review', kind: 'tool', mcp: { server: 'paseo', tool: 'pr_review' } };
    for (const [approval, action] of [['autopilot', 'allow'], ['supervised', 'user'], ['manual', 'user']] as const) {
      expect(decide(call, { provider: 'claude', policyClass: 'member', reviewer: true }, rules(approval)).action, approval).toBe(action);
    }
    const slack: PolicyRequest = { name: 'mcp__slack__slack_send_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_send_message' } };
    expect(decide(slack, { provider: 'claude', policyClass: 'member', reviewer: true }, { ...rules('autopilot'), externalTools: ['slack'] }).action).toBe('deny');
  });

  test('a pr_review call is never kept: no always, no grant, and two reviews under one title are two questions', () => {
    for (const name of ['paseo_pr_review', 'mcp__paseo__pr_review']) {
      const call = (id: string, pr: number) => ({ id, name, kind: 'tool', title: 'paseo pr_review', input: { pr, event: 'approve', body: `review ${pr}` } }) as never;
      const cls = classifyForMember(call('a', 7), 'claude', DEFAULT_RULES);
      expect(cls.kind, name).toBe('review-post');
      expect(persistsAllow(cls)).toBe(false);
      expect(grantableAction(cls, call('a', 7))).toBe(false);
      expect(equivalenceKey(call('a', 7), cls)).not.toBe(equivalenceKey(call('b', 8), cls));
    }
  });

  test('the reviewer merge deny reads shell commands only: a tool whose prose mentions gh pr merge is not denied', () => {
    const prose: PolicyRequest = { name: 'paseo_other_tool', kind: 'tool', mcp: { server: 'paseo', tool: 'other_tool' }, description: 'Never run gh pr merge 7 yourself', title: 'gh pr merge notes' };
    for (const approval of ['autopilot', 'supervised'] as ApprovalMode[]) {
      expect(decide(prose, { provider: 'claude', policyClass: 'member', reviewer: true }, rules(approval)).action, approval).toBe('allow');
    }
  });

  test('the hook marks a charter reviewer (by kind or by the kind its label says) and no one else', async () => {
    const members = [member('coder-1'), member('rev', { kind: 'reviewer' }), member('reviewer-x')];
    h = harness(['coder-1', 'rev', 'reviewer-x'], members);
    h.store.update('guess', team => { team.charter = { ...charter(members), externalTools: [] }; });
    const policy = new PermissionPolicy({ store: h.store });
    const agent = (label: string) => hookAgent({ id: `a-${label}`, provider: 'claude-team', metadata: { team: { id: 'Guess', label } } });
    const bash = (command: string, id: string) => ({ id, provider: 'claude', name: 'Bash', kind: 'tool', input: { command } }) as never;
    for (const label of ['rev', 'reviewer-x']) expect((await policy.onPermission(h.paseo.api, agent(label), bash('gh pr merge 7 --squash', `m-${label}`)))?.action, label).toBe('deny');
    expect((await policy.onPermission(h.paseo.api, agent('coder-1'), bash('gh pr merge 7 --squash', 'c1')))?.action).toBe('allow');
    expect((await policy.onPermission(h.paseo.api, agent('rev'), bash('gh pr review 7 -R BenjixD/agent-teams --approve', 'r1')))?.action).toBe('deny');
    expect(h.paseo.sends).toEqual([]);
  });
});

describe('what a reviewer is told', () => {
  const input = (label: string, planned: object, postsReviews?: boolean) => ({
    meta: { teamId: 'big-change', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates', ...(postsReviews ? { postsReviews } : {}),
    team: { id: 'big-change', name: 'big-change', members: [], charter: { ...charter([member('rev', planned), member('coder-1')]) } } as never,
  });

  test('the reviewer that has pr_review is pointed at it (a verdict of 3 lines, never gh, the user asked first, no merge); a team reviewer and a coder are not', () => {
    expect(buildTeamPrompt(input('rev', { kind: 'reviewer' }, true))).toMatch(/goes with pr_review \(pr, repo, event approve\|request_changes\|comment, body of at most 3 lines.*not with gh, and the user is asked first.*You do not merge/);
    expect(buildTeamPrompt(input('rev', { kind: 'reviewer' }))).not.toContain('pr_review');
    expect(buildTeamPrompt(input('coder-1', {}, true))).not.toContain('pr_review');
  });

  test('G21 C4: a team reviewer is told its verdict is its task_update and report and never to ask for a post; a coder keeps the generic line', () => {
    const text = buildTeamPrompt(input('rev', { kind: 'reviewer' }));
    expect(text).toContain('Your verdict is your task_update and your report: never ask for it to be posted.');
    expect(text).not.toContain('If something must be posted');
    expect(buildTeamPrompt(input('coder-1', {}))).toContain('If something must be posted, say so in your task_update');
    expect(buildTeamPrompt(input('rev', { kind: 'reviewer' }, true))).toContain('If something must be posted, say so in your task_update');
  });
});
