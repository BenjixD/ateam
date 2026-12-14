import { afterEach, describe, expect, test } from 'vitest';
import { launchMember, launchMemberTool, memberProvider, withModel } from '../../server/team/launch';
import { autoAllowTeamTool, isTeamToolRequest } from '../../server/team/permissions';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const run = (label: string, input: Record<string, unknown>) => {
  const tool = launchMemberTool({ store: h.store, tasks: h.service, recordedWithinMs: 20, sleep: async () => {} });
  const agent = hookAgent({ id: `a-${label}`, metadata: { team: { project: 'Guess', label } } });
  return tool.execute(tool.input.parse(input), { agent, paseo: h.paseo.api, signal: new AbortController().signal });
};

describe('launch_member', () => {
  test('creates the charter member in the team workspace with its provider, model and brief', async () => {
    h = harness([], [member('p1', { role: 'plays the guess', agent: 'claude', model: 'claude-sonnet-5-5', context: 'Pick a number.', state: 'planned' })]);
    const result = await run('orchestrator', { member: 'p1', brief: 'Max is 100.' });
    expect(result.isError).toBeUndefined();
    const [call] = h.paseo.calls.agentCreate as any[];
    expect(call).toMatchObject({ workspaceId: 'wks_1', title: 'p1', config: { provider: 'claude/claude-sonnet-5-5' }, metadata: { team: { project: 'Guess', label: 'p1' } } });
    expect(call.prompt).toContain('You are p1 on Guess: plays the guess.');
    expect(call.prompt).toContain('Pick a number.');
    expect(call.prompt).toContain('Max is 100.');
    expect(call.prompt).not.toContain('{{');
  });

  test('only the orchestrator, only charter members, only once', async () => {
    h = harness(['p1'], [member('p1'), member('p2', { state: 'planned' })]);
    expect((await run('p1', { member: 'p2' })).text).toContain('Only the orchestrator');
    expect((await run('orchestrator', { member: 'zzz' })).text).toContain('Unknown team member');
    expect((await run('orchestrator', { member: 'p1' })).text).toContain('already on the team');
  });

  test('needs an approved charter', async () => {
    h = harness([]);
    expect((await run('orchestrator', { member: 'p1' })).text).toContain('approve_team');
  });

  test('the provider is the charter member\'s, else the orchestrator\'s, with a default worker model', () => {
    expect(memberProvider(member('a'), 'opencode-team/anthropic/claude-opus-5-5')).toBe('opencode/anthropic/claude-sonnet-5-5');
    expect(memberProvider(member('a', { agent: 'codex' }), 'opencode')).toBe('codex');
    expect(memberProvider(member('a', { model: 'x/y' }), 'claude-team')).toBe('claude/x/y');
  });

  test('a provider with no model of ours gets the first current model Paseo lists', async () => {
    h = harness([]);
    expect(await withModel(h.paseo.api, 'codex')).toBe('codex/gpt-1');
    expect(await withModel(h.paseo.api, 'opencode/a/b')).toBe('opencode/a/b');
    await expect(withModel(h.paseo.api, 'claude')).rejects.toThrow(/give the member a model/);
  });

  test('waits until the member is on the roster, so a task_send right after finds it', async () => {
    h = harness([], [member('p1', { state: 'planned' })]);
    let polls = 0;
    const real = h.store.get.bind(h.store);
    h.store.get = (id: string) => {
      const team = real(id)!;
      if (++polls > 3) team.members.push({ label: 'p1', serverId: 'srv_1', agentId: 'agent-1', provider: 'opencode', addedAt: 'now' });
      return team;
    };
    const out = await launchMember(h.paseo.api, { store: h.store, tasks: h.service, sleep: async () => {} }, real('guess')!, { member: 'p1' });
    expect(out.agentId).toBe('agent-1');
    expect(polls).toBeGreaterThan(3);
  });
});

describe('permission auto-allow', () => {
  test.each([
    [{ name: 'mcp__paseo__task_send' }, true],
    [{ name: 'paseo.task_wait' }, true],
    [{ name: 'x', mcp: { server: 'paseo', tool: 'launch_member' } }, true],
    [{ name: 'paseo.approve_team' }, true],
    [{ name: 'mcp__paseo__create_agent' }, false],
    [{ name: 'Bash' }, false],
    [{ name: 'CodexBash' }, false],
    [{ name: 'shell' }, false],
    [{ name: 'x', mcp: { server: 'github', tool: 'task_send' } }, false],
  ])('%j -> %s', (request, expected) => {
    expect(isTeamToolRequest(request as never)).toBe(expected);
  });
});

describe('autoAllowTeamTool', () => {
  const request = (name: string) => ({ id: 'req_1', provider: 'claude', name, kind: 'tool' }) as never;
  const memberAgent = hookAgent({ id: 'a-p1', metadata: { team: { project: 'Guess', label: 'p1' } } });

  test('answers allow for a team member calling a team tool', async () => {
    h = harness(['p1']);
    expect(await autoAllowTeamTool(h.paseo.api, memberAgent, request('mcp__paseo__task_update'))).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([{ agentId: 'a-p1', requestId: 'req_1', response: { behavior: 'allow' } }]);
  });

  test('leaves other tools and agents outside a team alone', async () => {
    h = harness(['p1']);
    expect(await autoAllowTeamTool(h.paseo.api, memberAgent, request('Bash'))).toBe(false);
    expect(await autoAllowTeamTool(h.paseo.api, hookAgent({ id: 'z' }), request('mcp__paseo__task_send'))).toBe(false);
    expect(h.paseo.permissionResponses).toEqual([]);
  });
});
