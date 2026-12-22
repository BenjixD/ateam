import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { afterEach, describe, expect, test } from 'vitest';
import type { ApprovalMode } from '../../server/model';
import { Identity } from '../../server/team/identity';
import { equivalenceKey, grantableAction, persistsAllow } from '../../server/team/actionGrants';
import { classifyForMember, decide, DEFAULT_RULES, type PolicyProvider, type PolicyRequest } from '../../server/team/policy';
import { PermissionPolicy } from '../../server/team/permissions';
import { buildTeamPrompt } from '../../server/team/prompt';
import { prReviewTool, REVIEW_REPO, reviewEnv, type RunGh } from '../../server/team/prReview';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const REPO_ARGS = ['pr', 'review'];
const setUp = (opts: { rules?: (repo: string) => string; ok?: boolean } = {}) => {
  const members = [member('coder-1'), member('rev', { kind: 'reviewer' }), member('reviewer-x'), member('comm', { kind: 'communicator' })];
  h = harness(['coder-1', 'rev', 'reviewer-x', 'comm'], members);
  const repo = join(h.root, 'checkout');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const other = join(h.root, 'other');
  mkdirSync(join(other, '.git'), { recursive: true });
  h.store.update('guess', team => { team.charter = { ...charter(members), rules: (opts.rules ?? (dir => `Repos: agent-teams at ${dir}`))(repo) }; });
  const calls: string[][] = [];
  const run: RunGh = async args => { calls.push(args); return opts.ok === false ? { ok: false, text: 'GraphQL: Can not approve your own pull request' } : { ok: true, text: 'https://github.com/BenjixD/agent-teams/pull/7#pullrequestreview-1' }; };
  const checkout = realpathSync(repo);
  const tool = prReviewTool(new Identity({ store: h.store }), { run, checkout: () => checkout });
  const callAs = async (label: string, input: Record<string, unknown>) => {
    const agent = hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
    const context: AgentToolContext = { agent, paseo: h.paseo.api, signal: new AbortController().signal };
    return tool.execute(tool.input.parse(input), context);
  };
  return { calls, callAs, tool, other: realpathSync(other), run };
};

describe('pr_review: a reviewer posts a review to the agent-teams repository, and nothing else', () => {
  test.each([
    [{ pr: 7, event: 'approve', body: 'looks good' }, ['--approve', '--body', 'looks good']],
    [{ pr: 7, event: 'request_changes', body: 'needs a test' }, ['--request-changes', '--body', 'needs a test']],
    [{ pr: 7, event: 'comment', body: 'a note' }, ['--comment', '--body', 'a note']],
    [{ pr: 7, event: 'approve', body: '' }, ['--approve']],
  ])('%j posts one gh pr review with the repository fixed', async (input, tail) => {
    const { calls, callAs } = setUp();
    for (const label of ['rev', 'reviewer-x']) {
      calls.length = 0;
      const result = await callAs(label, input);
      expect(result.isError, label).toBeUndefined();
      expect(calls).toEqual([[...REPO_ARGS, '7', '-R', `github.com/${REVIEW_REPO}`, ...tail]]);
    }
  });

  test('the text is one argument whatever it holds, and the repository cannot be named by the caller', async () => {
    const { calls, callAs } = setUp();
    const body = '--approve; gh pr merge 7 && $(rm -rf ~) `x` \n- list';
    await callAs('rev', { pr: 7, event: 'comment', body, repo: 'someone/else', R: 'x' });
    expect(calls).toEqual([[...REPO_ARGS, '7', '-R', 'github.com/BenjixD/agent-teams', '--comment', '--body', body]]);
  });

  test('an input that is not an approve, request_changes or comment on a positive integer is refused before anything runs', () => {
    const { tool } = setUp();
    for (const bad of [{ pr: 0, event: 'approve', body: '' }, { pr: -1, event: 'approve', body: '' }, { pr: 1.5, event: 'approve', body: '' }, { pr: '7', event: 'approve', body: '' }, { pr: 7, event: 'merge', body: 'x' }, { pr: 7, event: 'close', body: 'x' }, { pr: 7, event: 'approve', body: 'x'.repeat(60_001) }, { pr: 7, event: 'approve' }]) {
      expect(tool.input.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  test('a request for changes or a comment needs text', async () => {
    const { calls, callAs } = setUp();
    for (const event of ['request_changes', 'comment']) expect(await callAs('rev', { pr: 7, event, body: '  ' })).toMatchObject({ isError: true, text: expect.stringContaining('needs body text') });
    expect(calls).toEqual([]);
  });

  test('only a reviewer: a coder, the communicator, the orchestrator and a stranger are refused, and nothing runs', async () => {
    const { calls, callAs } = setUp();
    for (const label of ['coder-1', 'comm', 'orchestrator', 'nobody']) {
      expect(await callAs(label, { pr: 7, event: 'approve', body: 'x' }), label).toMatchObject({ isError: true });
    }
    expect(calls).toEqual([]);
  });

  test('only for a team whose charter records the plugin\'s checkout: another repository, or none, is refused', async () => {
    for (const rules of [(_: string) => 'Repos: iterm-mcp at /nonexistent', (_: string) => 'no repositories here']) {
      const { calls, callAs } = setUp({ rules });
      expect(await callAs('rev', { pr: 7, event: 'approve', body: 'x' })).toMatchObject({ isError: true, text: expect.stringContaining('records that checkout') });
      expect(calls).toEqual([]);
      h.cleanup();
    }
    const { calls, callAs, other } = setUp({ rules: () => '' });
    h.store.update('guess', team => { team.charter = { ...team.charter!, rules: `Repos: x at ${other}` }; });
    expect(await callAs('rev', { pr: 7, event: 'approve', body: 'x' })).toMatchObject({ isError: true });
    expect(calls).toEqual([]);
  });

  test('a failure of gh is an error result with its reason, not an exception', async () => {
    const { callAs } = setUp({ ok: false });
    expect(await callAs('rev', { pr: 7, event: 'approve', body: '' })).toMatchObject({ isError: true, text: expect.stringContaining('Can not approve your own pull request') });
  });
});

describe('the review token is a private file, not an environment variable', () => {
  test('no file: the daemon login; a private file: GH_TOKEN for gh only; a file others can read: refused', () => {
    h = harness(['x']);
    const file = join(h.root, 'review-gh-token');
    expect(reviewEnv(file)).toMatchObject({ env: expect.not.objectContaining({ GH_TOKEN: 'dummy-token' }) });
    writeFileSync(file, 'dummy-token\n');
    chmodSync(file, 0o644);
    expect(reviewEnv(file)).toMatchObject({ error: expect.stringContaining('owner only') });
    chmodSync(file, 0o600);
    expect(reviewEnv(file)).toMatchObject({ env: { GH_TOKEN: 'dummy-token', GH_PROMPT_DISABLED: '1' } });
    expect(process.env.GH_TOKEN).not.toBe('dummy-token');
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

  test('a call of pr_review is an ordinary tool action: answered in autopilot and supervised, the user\'s in manual; Slack and Jira are unchanged', () => {
    const call: PolicyRequest = { name: 'paseo_pr_review', kind: 'tool', mcp: { server: 'paseo', tool: 'pr_review' } };
    for (const [approval, action] of [['autopilot', 'allow'], ['supervised', 'allow'], ['manual', 'user']] as const) {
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
  const input = (label: string, planned: object) => ({
    meta: { teamId: 'big-change', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates',
    team: { id: 'big-change', name: 'big-change', members: [], charter: { ...charter([member('rev', planned), member('coder-1')]) } } as never,
  });

  test('a reviewer\'s first prompt names pr_review and says it does not merge; a coder\'s does not mention it', () => {
    expect(buildTeamPrompt(input('rev', { kind: 'reviewer' }))).toMatch(/posted with pr_review \(pr, event approve\|request_changes\|comment, body\), not with gh; you do not merge/);
    expect(buildTeamPrompt(input('coder-1', {}))).not.toContain('pr_review');
  });
});
