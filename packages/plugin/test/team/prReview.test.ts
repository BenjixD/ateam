import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { afterEach, describe, expect, test } from 'vitest';
import type { ApprovalMode } from '../../server/model';
import { Identity } from '../../server/team/identity';
import { equivalenceKey, grantableAction, persistsAllow } from '../../server/team/actionGrants';
import { classifyForMember, decide, DEFAULT_RULES, type PolicyProvider, type PolicyRequest } from '../../server/team/policy';
import { PermissionPolicy } from '../../server/team/permissions';
import { buildTeamPrompt } from '../../server/team/prompt';
import { bodyProblem, MAX_BODY, prReviewTool, prVerdictTool, type RunGh } from '../../server/team/prReview';
import { MAX_ISSUE_TEXT, MAX_ISSUES, revisionOf } from '../../server/team/prVerdicts';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const postArgs = (body: string, sha = 'a'.repeat(40)) => ['api', '--hostname', 'github.com', '-X', 'POST', 'repos/acme/mono/pulls/7/reviews', '-f', 'event=REQUEST_CHANGES', '-f', `commit_id=${sha}`, '-f', `body=${body}`, '--jq', '.html_url'];
const setUp = (opts: { gate?: object | null; alwaysOn?: boolean; reviewers?: string[] } = {}) => {
  const reviewers = opts.reviewers ?? ['rev', 'reviewer-x'];
  const members = [member('coder-1'), ...reviewers.map(label => member(label, label === 'rev' ? { kind: 'reviewer' } : {})), member('comm', { kind: 'communicator' })];
  h = harness(['coder-1', ...reviewers, 'comm'], members);
  h.store.update('guess', team => {
    team.charter = charter(members);
    if (opts.alwaysOn !== false) team.alwaysOn = { dailyBudget: 5, since: '2026-12-22T00:00:00Z', budgetCounts: 'all' } as never;
  });
  if (opts.gate !== null) writeFileSync(join(h.store.folder('guess'), 'gate.json'), JSON.stringify(opts.gate ?? { repos: ['acme/mono', 'acme/k8s'] }));
  const calls: string[][] = [];
  const state: { fail: boolean; head: string; headOk: boolean; onHead?: () => Promise<unknown> } = { fail: false, head: 'a'.repeat(40), headOk: true };
  const run: RunGh = async args => {
    if (args[0] === 'pr') { await state.onHead?.(); return state.headOk ? { ok: true, text: state.head } : { ok: false, text: 'HTTP 502' }; }
    calls.push(args);
    if (state.fail) { state.fail = false; return { ok: false, text: 'GraphQL: Can not review this pull request' }; }
    return { ok: true, text: 'https://github.com/acme/mono/pull/7#pullrequestreview-1' };
  };
  const options = { run, folder: (id: string) => h.store.folder(id) };
  const review = prReviewTool(new Identity({ store: h.store }), options);
  const record = prVerdictTool(new Identity({ store: h.store }), options);
  const pick = (input: Record<string, unknown>) => ('body' in input ? review : record);
  const tool = { input: { safeParse: (input: Record<string, unknown>) => pick(input).input.safeParse(input) } };
  const callAs = async (label: string, input: Record<string, unknown>, unparsed = false) => {
    const agent = hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
    const context: AgentToolContext = { agent, paseo: h.paseo.api, signal: new AbortController().signal };
    const which = pick(input);
    return which.execute((unparsed ? input : which.input.parse(input)) as never, context);
  };
  return { calls, callAs, tool, failNext: () => { state.fail = true; }, state };
};

describe('pr_verdict and pr_review: only the blocking issues every reviewer raised are posted, as one request for changes', () => {
  const SHA = 'a'.repeat(40);
  const base = { pr: 7, repo: 'acme/mono', sha: SHA };
  const verdict = (label: string, issues: Array<[string, string]>, confirms?: string[], extra: object = {}) =>
    ({ ...base, issues: issues.map(([code, text]) => ({ code, text })), ...(confirms ? { confirms } : {}), ...extra });
  const text = (result: { text?: string }) => result.text ?? '';
  const rev = (issues: Array<[string, string]>) => ({ revision: revisionOf(issues.map(([code, text]) => ({ code, text }))) });
  const RA = rev([['A1', 'a bug']]);

  test('both reviewers raise the same blocking issue: it is posted as one request for changes, with exactly the text pr_verdict gave', async () => {
    const { calls, callAs } = setUp();
    expect(await callAs('rev', verdict('rev', [['mono#7-S1', 'Missing nil check in x.go:12'], ['mono#7-S2', 'Breaks the retry path']]))).toMatchObject({ text: expect.stringContaining('Waiting for reviewer-x') });
    const seen = await callAs('reviewer-x', verdict('reviewer-x', [['mono#7-G1', 'Missing nil check']]));
    expect(text(seen)).toContain('mono#7-S1: Missing nil check in x.go:12');
    const done = text(await callAs('reviewer-x', verdict('reviewer-x', [['mono#7-G1', 'Missing nil check']], ['mono#7-S1'], rev([['mono#7-S1', 'Missing nil check in x.go:12'], ['mono#7-S2', 'Breaks the retry path']]))));
    expect(done).toContain('Raised by all of them:\nmono#7-S1: Missing nil check in x.go:12');
    expect(done).not.toContain('Breaks the retry path\nTo post');
    const body = 'mono#7-S1: Missing nil check in x.go:12';
    expect(done).toContain(`exactly:\n${body}`);
    expect(calls).toEqual([]);
    const posted = await callAs('rev', { ...base, body });
    expect(posted.isError).toBeUndefined();
    expect(calls).toEqual([postArgs(body)]);
  });

  test('the reviewers do not agree: nothing is posted, not even an approval, and pr_review refuses', async () => {
    const { calls, callAs } = setUp();
    await callAs('rev', verdict('rev', [['A1', 'a bug']]));
    const first = text(await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'another bug']])));
    expect(first).toContain('A1: a bug');
    expect(first).toContain('call again with confirms');
    const done = await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'another bug']], []));
    expect(text(done)).toContain('nothing will be posted, not even an approval');
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('nothing is posted, not even an approval') });
    expect(calls).toEqual([]);
  });

  test('no blocking issue at all (an approving review): nothing is posted either', async () => {
    const { calls, callAs } = setUp();
    await callAs('rev', verdict('rev', []));
    expect(text(await callAs('reviewer-x', verdict('reviewer-x', [])))).toContain('nothing will be posted');
    expect(await callAs('rev', { ...base, body: 'looks good' })).toMatchObject({ isError: true });
    expect(calls).toEqual([]);
  });

  test('a post waits for every reviewer: with one recorded, pr_review refuses', async () => {
    const { calls, callAs } = setUp();
    await callAs('rev', verdict('rev', [['A1', 'a bug']]));
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('waiting for reviewer-x') });
    expect(await callAs('rev', { ...base, pr: 8, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('No reviewer has recorded') });
    expect(calls).toEqual([]);
  });

  test('either reviewer may be first, and a reviewer cannot confirm what the anchor did not raise, nor confirm its own', async () => {
    const { callAs } = setUp();
    await callAs('reviewer-x', verdict('reviewer-x', [['X1', 'a bug']]));
    expect(await callAs('rev', verdict('rev', [['R1', 'x']], ['nope']))).toMatchObject({ isError: true, text: expect.stringContaining('not an issue reviewer-x recorded') });
    expect(await callAs('rev', verdict('rev', [['R1', 'x']], ['X1']))).toMatchObject({ isError: true, text: expect.stringContaining('no revision given') });
    await callAs('rev', verdict('rev', [['R1', 'x']]));
    expect(await callAs('reviewer-x', verdict('reviewer-x', [['X1', 'a bug']], ['X1'], rev([['X1', 'a bug']])))).toMatchObject({ isError: true, text: expect.stringContaining('nothing to confirm') });
    expect(text(await callAs('rev', verdict('rev', [['R1', 'x']], ['X1'], rev([['X1', 'a bug']]))))).toContain('Raised by all of them:\nX1: a bug');
  });

  test('the text must be exactly the agreed one; any other is refused with the right one, and nothing runs', async () => {
    const { calls, callAs } = setUp();
    await callAs('rev', verdict('rev', [['A1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']], ['A1'], RA));
    for (const body of ['A1: a bug and more', 'approve', 'A1: a bug\nA2: invented']) {
      expect(await callAs('rev', { ...base, body }), body).toMatchObject({ isError: true, text: expect.stringContaining('exactly:\nA1: a bug') });
    }
    expect(await callAs('rev', { ...base, sha: 'b'.repeat(40), body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('No reviewer has recorded') });
    expect(calls).toEqual([]);
  });

  test('a new head commit starts over; the same head is posted once, and a failed post may be tried again', async () => {
    const { calls, callAs, failNext, state } = setUp();
    const agree = async (sha: string) => {
      await callAs('rev', verdict('rev', [['A1', 'a bug']], undefined, { sha }));
      await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']], undefined, { sha }));
      await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']], ['A1'], { sha, ...RA }));
    };
    await agree(SHA);
    failNext();
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('GitHub did not take the review') });
    expect((await callAs('rev', { ...base, body: 'A1: a bug' })).isError).toBeUndefined();
    expect(await callAs('reviewer-x', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('posted already') });
    expect(await callAs('reviewer-x', verdict('reviewer-x', [], []))).toMatchObject({ isError: true, text: expect.stringContaining('posted already') });
    const next = 'c'.repeat(40);
    state.head = next;
    await agree(next);
    expect((await callAs('rev', { ...base, sha: next, body: 'A1: a bug' })).isError).toBeUndefined();
    expect(calls).toHaveLength(3);
    // The first head was posted: going back to it (a force-push to the same commit) does not post again.
    state.head = SHA;
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('posted already') });
    expect(calls).toHaveLength(3);
  });

  test('a push after the verdicts: the head is read before posting, and a post of an older head is refused, with nothing run', async () => {
    const { calls, callAs, state } = setUp();
    await callAs('rev', verdict('rev', [['A1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']], ['A1'], RA));
    state.head = 'd'.repeat(40);
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('older head') });
    state.headOk = false;
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('could not be read') });
    expect(calls).toEqual([]);
    state.headOk = true;
    state.head = SHA.toUpperCase();
    expect((await callAs('rev', { ...base, body: 'A1: a bug' })).isError).toBeUndefined();
    expect(calls).toEqual([postArgs('A1: a bug')]);
  });

  test('a verdict changed while the head is being read: the post is refused on the record as it is then', async () => {
    const { calls, callAs, state } = setUp();
    await callAs('rev', verdict('rev', [['A1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']], ['A1'], RA));
    state.onHead = () => callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']], []));
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('changed while the head was being read') });
    expect(calls).toEqual([]);
  });

  test('two reviewers posting at the same moment post once', async () => {
    const { calls, callAs } = setUp();
    await callAs('rev', verdict('rev', [['A1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'a bug']], ['A1'], RA));
    const both = await Promise.all([callAs('rev', { ...base, body: 'A1: a bug' }), callAs('reviewer-x', { ...base, body: 'A1: a bug' })]);
    expect(both.filter(result => result.isError)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  test('an anchor that changes an issue the other reviewer confirmed has it withdrawn: the new wording is not agreed until it is confirmed again', async () => {
    const { calls, callAs } = setUp();
    await callAs('rev', verdict('rev', [['A1', 'a small bug'], ['A2', 'a real bug']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']]));
    const before = rev([['A1', 'a small bug'], ['A2', 'a real bug']]);
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']], ['A1', 'A2'], before));
    const changed = text(await callAs('rev', verdict('rev', [['A1', 'a SECURITY hole'], ['A2', 'a real bug']])));
    expect(changed).toContain('reviewer-x:A1 must be confirmed again');
    expect(changed).toContain('Raised by all of them:\nA2: a real bug');
    expect(changed).not.toContain('SECURITY hole\nTo post');
    expect(await callAs('rev', { ...base, body: 'A1: a SECURITY hole\nA2: a real bug' })).toMatchObject({ isError: true, text: expect.stringContaining('exactly:\nA2: a real bug') });
    expect(calls).toEqual([]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const stale = await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']], ['A1', 'A2'], before));
      expect(stale).toMatchObject({ isError: true, text: expect.stringContaining('is not the current one') });
      expect(stale.text).toContain('A1: a SECURITY hole');
    }
    expect(text(await callAs('rev', verdict('rev', [['A1', 'a SECURITY hole'], ['A2', 'a real bug']])))).toContain('Raised by all of them:\nA2: a real bug');
    const again = text(await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']], ['A1', 'A2'], rev([['A1', 'a SECURITY hole'], ['A2', 'a real bug']]))));
    expect(again).toContain('A1: a SECURITY hole\nA2: a real bug');
  });

  test('a reviewer of the charter that is not on the roster (never launched, or gone) is still waited for', async () => {
    const { calls, callAs } = setUp();
    h.store.update('guess', team => { team.members = team.members.filter(m => m.label !== 'reviewer-x'); });
    const done = text(await callAs('rev', verdict('rev', [['A1', 'a bug']])));
    expect(done).toContain('Waiting for reviewer-x');
    expect(await callAs('rev', { ...base, body: 'A1: a bug' })).toMatchObject({ isError: true, text: expect.stringContaining('waiting for reviewer-x') });
    expect(calls).toEqual([]);
  });

  test('more agreed issues than fit are cut to the cap with a count, whatever is posted stays within 3 lines and 400 characters', async () => {
    const { calls, callAs } = setUp();
    const issues = Array.from({ length: 6 }, (_, i): [string, string] => [`I${i}`, `issue number ${i} ${'x'.repeat(100)}`]);
    await callAs('rev', verdict('rev', issues));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']]));
    const done = text(await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']], issues.map(([code]) => code), rev(issues))));
    const body = done.split('exactly:\n')[1];
    expect(bodyProblem(body)).toBeUndefined();
    expect(body).toMatch(/\+\d+ more agreed blocking issues$/);
    expect((await callAs('rev', { ...base, body })).isError).toBeUndefined();
    expect(calls).toEqual([postArgs(body)]);
  });

  test('the posted text is capped by the schema: at most 3 lines and 400 characters, a whole review is refused', async () => {
    const { calls, tool, callAs } = setUp();
    expect(tool.input.safeParse({ ...base, body: 'x'.repeat(MAX_BODY) }).success).toBe(true);
    expect(tool.input.safeParse({ ...base, body: 'x'.repeat(MAX_BODY + 1) }).success).toBe(false);
    for (const body of ['a\nb\nc\nd', 'a\n\nb\nc', 'a\rb\rc\rd', 'a\u2028b\u2028c\u2028d']) {
      expect(tool.input.safeParse({ ...base, body }).success, JSON.stringify(body)).toBe(false);
      expect(await callAs('rev', { ...base, body }, true), JSON.stringify(body)).toMatchObject({ isError: true, text: expect.stringContaining('at most 3 lines') });
    }
    expect(await callAs('rev', { ...base, body: '  ' + 'x'.repeat(MAX_BODY + 1) }, true)).toMatchObject({ isError: true, text: expect.stringContaining('at most 400 characters') });
    expect(calls).toEqual([]);
  });

  test('the text is one argument whatever it holds: an issue that looks like a flag or a command is only text', async () => {
    const { calls, callAs } = setUp();
    const hostile = '--approve; gh pr merge 7 $(rm -rf ~) `x`';
    await callAs('rev', verdict('rev', [['A1', hostile]]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']]));
    await callAs('reviewer-x', verdict('reviewer-x', [['B1', 'b']], ['A1'], rev([['A1', hostile]])));
    await callAs('rev', { ...base, body: `A1: ${hostile}` });
    expect(calls).toEqual([postArgs(`A1: ${hostile}`)]);
  });

  test('an issue is one short line: a line break, a code with a space, a long text, too many issues, a repeated code are refused', async () => {
    const { tool, callAs } = setUp();
    const parse = (issues: unknown) => tool.input.safeParse({ ...base, issues }).success;
    expect(parse([{ code: 'A1', text: 'a\nb' }])).toBe(false);
    expect(parse([{ code: 'A 1', text: 'a' }])).toBe(false);
    expect(parse([{ code: 'A1', text: 'x'.repeat(MAX_ISSUE_TEXT + 1) }])).toBe(false);
    expect(parse(Array.from({ length: MAX_ISSUES + 1 }, (_, i) => ({ code: `I${i}`, text: 'x' })))).toBe(false);
    expect(await callAs('rev', verdict('rev', [['A1', 'a'], ['A1', 'b']]), true)).toMatchObject({ isError: true, text: expect.stringContaining('same code') });
  });

  test('the repository is always named and one the gate watches; the head is a full commit id; nothing runs otherwise', async () => {
    const { calls, callAs } = setUp({ gate: { repos: ['acme/mono'] } });
    for (const repo of ['someone/else', 'acme/mono --repo x', 'acme', '../x/y', ' ']) {
      expect(await callAs('rev', { ...verdict('rev', []), repo }, true), repo).toMatchObject({ isError: true, text: expect.stringContaining('not a repository this team') });
      expect(await callAs('rev', { ...base, repo, body: 'x' }, true), repo).toMatchObject({ isError: true });
    }
    expect(await callAs('rev', { ...verdict('rev', []), sha: 'abc123' })).toMatchObject({ isError: true, text: expect.stringContaining('full 40-character') });
    expect((await callAs('rev', { ...verdict('rev', []), repo: 'ACME/Mono' })).isError).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test('a repository name too long to read in the question is refused by the schema', () => {
    const { tool } = setUp();
    expect(tool.input.safeParse({ ...base, repo: `acme/${'m'.repeat(100)}`, body: 'x' }).success).toBe(false);
  });

  test('only a reviewer: a coder, the communicator, the orchestrator and a stranger are refused by both tools, and nothing is recorded or run', async () => {
    const { calls, callAs } = setUp();
    for (const label of ['coder-1', 'comm', 'orchestrator', 'nobody']) {
      expect(await callAs(label, verdict(label, [['A1', 'x']])), label).toMatchObject({ isError: true });
      expect(await callAs(label, { ...base, body: 'A1: x' }), label).toMatchObject({ isError: true });
    }
    expect(existsSync(join(h.store.folder('guess'), 'pr-verdicts.json'))).toBe(false);
    expect(calls).toEqual([]);
  });

  test('only on an always-on team with a PR gate: a team reviewer is told its verdict stays in the reports; no gate, or no repository, is refused', async () => {
    for (const opts of [{ alwaysOn: false }, { gate: null }, { gate: { repos: [] } }] as const) {
      const { calls, callAs } = setUp(opts);
      expect(await callAs('rev', verdict('rev', [])), JSON.stringify(opts)).toMatchObject({ isError: true, text: expect.stringContaining('stay in its reports') });
      expect(await callAs('rev', { ...base, body: 'x' }), JSON.stringify(opts)).toMatchObject({ isError: true, text: expect.stringContaining('stay in its reports') });
      expect(calls).toEqual([]);
      h.cleanup();
    }
  });

  test('a team with a single reviewer posts that reviewer\'s own blocking issues', async () => {
    const { calls, callAs } = setUp({ reviewers: ['rev'] });
    const done = text(await callAs('rev', verdict('rev', [['A1', 'a bug']])));
    expect(done).toContain('Raised by all of them:\nA1: a bug');
    expect((await callAs('rev', { ...base, body: 'A1: a bug' })).isError).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe('the policy around pr_review: a reviewer never posts or merges, a coder\'s merge follows the Permissions control, and manual still asks', () => {
  const rules = (approval: ApprovalMode) => ({ ...DEFAULT_RULES, approval });
  const shell = (command: string, provider: PolicyProvider): PolicyRequest =>
    provider === 'opencode' ? { name: 'shell', kind: 'tool', input: { command } } : provider === 'claude' ? { name: 'Bash', kind: 'tool', input: { command } } : { name: 'CodexBash', kind: 'tool', input: { command: `/bin/zsh -lc ${JSON.stringify(command)}` } };
  const providers: PolicyProvider[] = ['opencode', 'claude', 'codex'];

  test('a reviewer\'s own gh pr review and gh pr comment are denied; another member asks the user', () => {
    for (const provider of providers) {
      for (const command of ['gh pr review 7 -R BenjixD/agent-teams --approve', 'gh pr comment 7 -R BenjixD/agent-teams --body x']) {
        for (const reviewer of [true, false]) {
          const verdict = decide(shell(command, provider), { provider, policyClass: 'member', ...(reviewer ? { reviewer } : {}) }, rules('autopilot'));
          expect([verdict.action, verdict.class.kind], `${provider} ${command}`).toEqual([reviewer ? 'deny' : 'user', 'gh-write']);
        }
      }
    }
  });

  test('a reviewer is denied gh pr merge in every mode; a coder merges in autopilot and asks in supervised', () => {
    for (const provider of providers) {
      for (const approval of ['autopilot', 'supervised'] as ApprovalMode[]) {
        for (const command of ['gh pr merge 7 --squash', 'bash -c "gh pr merge 7"']) {
          expect(decide(shell(command, provider), { provider, policyClass: 'member', reviewer: true }, rules(approval)).action, `${provider} ${command}`).toBe('deny');
          expect(decide(shell(command, provider), { provider, policyClass: 'member' }, rules(approval)).action).toBe(approval === 'autopilot' ? 'allow' : 'user');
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
      const call = (id: string, pr: number) => ({ id, name, kind: 'tool', title: 'paseo pr_review', input: { pr, repo: 'acme/mono', body: `review ${pr}` } }) as never;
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
    expect((await policy.onPermission(h.paseo.api, agent('coder-1'), bash('gh pr merge 7 --squash', 'c1')))?.action).toBe('user');
    expect((await policy.onPermission(h.paseo.api, agent('rev'), bash('gh pr review 7 -R BenjixD/agent-teams --approve', 'r1')))?.action).toBe('deny');
    expect(h.paseo.sends.map(send => send.text.includes('coder-1') && send.text.startsWith('[permission]'))).toEqual([true]);
  });
});

describe('what a reviewer is told', () => {
  const input = (label: string, planned: object, postsReviews?: boolean) => ({
    meta: { teamId: 'big-change', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates', ...(postsReviews ? { postsReviews } : {}),
    team: { id: 'big-change', name: 'big-change', members: [], charter: { ...charter([member('rev', planned), member('coder-1')]) } } as never,
  });

  test('the reviewer that has pr_verdict and pr_review is pointed at them (only what every reviewer raised, 3 lines, never gh, the user asked first, no merge); a team reviewer and a coder are not', () => {
    expect(buildTeamPrompt(input('rev', { kind: 'reviewer' }, true))).toMatch(/record your blocking issues \(major ones only\) with pr_verdict.*every reviewer raised are posted, by pr_review with exactly the text pr_verdict gives you \(at most 3 lines\).*not with gh, and the user is asked first; nothing is posted, not even an approval.*You do not merge/);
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
