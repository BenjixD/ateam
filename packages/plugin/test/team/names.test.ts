import { describe, expect, test } from 'vitest';
import type { Team } from '../../server/projects';
import { agentName, MAX_SUMMARY_WORDS, Namer, nameForTask, orchestratorSummary, summarize } from '../../server/team/names';
import { fakePaseo } from '../helpers/fakes';

describe('summarize', () => {
  test('is the first line, at most six words, with no trailing punctuation', () => {
    expect(summarize('Fix the re-archive bug in the plugin hooks, then open a PR.')).toBe('Fix the re-archive bug');
    expect(summarize('Review PR #24.')).toBe('Review PR #24');
    expect(summarize('Fix it\nand more lines follow')).toBe('Fix it');
    expect(summarize('one two three four five six seven')).toBe('one two three four five six');
    expect(MAX_SUMMARY_WORDS).toBe(6);
  });

  test('a heading beats the lines before it; fences, rules and task headers are skipped', () => {
    expect(summarize('Some intro text\n\n## Meaningful agent names\nbody')).toBe('Meaningful agent names');
    expect(summarize('[task T-9 from orchestrator]\n```\nnot this\n```\n---\nUpdate the docs')).toBe('Update the docs');
    expect(summarize('[task T-9 from orchestrator] Update the docs')).toBe('Update the docs');
    expect(summarize('- Update the docs')).toBe('Update the docs');
  });

  test('takes off markup, links, bracketed paths and polite openers; a pull request URL becomes PR #n', () => {
    expect(summarize('Please review `server/team/names.ts` (the new file) now')).toBe('review server/team/names.ts now');
    expect(summarize('Review https://github.com/BenjixD/agent-teams/pull/24 for style')).toBe('Review PR #24 for style');
    expect(summarize('Look at https://example.com/x [see doc] first')).toBe('Look at first');
    expect(summarize('Could you: **rename** the agents')).toBe('rename the agents');
  });

  test('is the same every time and cut at a word within a length', () => {
    const text = 'Investigate extraordinarily-long-hyphenated-identifier-names and supercalifragilisticexpialidocious-things quickly';
    expect(summarize(text)).toBe(summarize(text));
    expect(summarize(text).length).toBeLessThanOrEqual(56);
    expect(summarize(text).endsWith('-')).toBe(false);
  });

  test('is empty when there is nothing to say, and reads A2A parts', () => {
    expect(summarize('')).toBe('');
    expect(summarize('\n```\ncode only\n```\n')).toBe('');
    expect(summarize([{ text: 'Fix the build' }, { text: 'second part' }])).toBe('Fix the build');
    expect(summarize([{}])).toBe('');
  });
});

describe('names', () => {
  test('"<Label>: <summary>", the bare label with no summary, the orchestrator capitalized', () => {
    expect(agentName('coder-3', 'iterm-mcp dead-code cleanup')).toBe('coder-3: iterm-mcp dead-code cleanup');
    expect(agentName('reviewer-1')).toBe('reviewer-1');
    expect(agentName('reviewer-1', '  ')).toBe('reviewer-1');
    expect(agentName('orchestrator', 'Paseo implementation on agent-teams')).toBe('Orchestrator: Paseo implementation on agent-teams');
  });

  test('the orchestrator: the project, then its current task, six words in all', () => {
    expect(orchestratorSummary('agent-teams')).toBe('agent-teams');
    expect(orchestratorSummary('agent-teams', 'Fix the re-archive bug in plugin')).toBe('agent-teams · Fix the re-archive bug');
    expect(orchestratorSummary('Paseo implementation on agent-teams', 'Fix the bug')).toBe('Paseo implementation on agent-teams · Fix');
    expect(orchestratorSummary('one two three four five', 'Fix the bug')).toBe('one two three four five');
    expect(orchestratorSummary('2a066a58-42ba-4163-b3c4-e049b9fd56ee', 'Fix the bug')).toBe('Fix the bug');
    expect(orchestratorSummary('2a066a58-42ba-4163-b3c4-e049b9fd56ee')).toBe('');
  });
});

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function namerWith(options: { paseoError?: Error; opencodeError?: Error; enabled?: boolean } = {}) {
  const calls = { paseo: [] as string[][], opencode: [] as string[][], log: [] as string[] };
  const namer = new Namer({
    paseo: async args => { calls.paseo.push(args); if (options.paseoError) throw options.paseoError; },
    opencode: async args => { calls.opencode.push(args); if (options.opencodeError) throw options.opencodeError; },
    log: message => calls.log.push(message),
    enabled: () => options.enabled ?? true,
  });
  return { namer, calls };
}

describe('Namer', () => {
  test('names the Paseo agent and its opencode session (the TUI shows the session title in the pane)', async () => {
    const { namer, calls } = namerWith();
    const paseo = fakePaseo();
    paseo.addAgent('a1', { provider: 'opencode-team/x' });
    await namer.rename(paseo.api, { agentId: 'a1' }, 'coder-2: fix bug');
    expect(calls.paseo).toEqual([['agent', 'update', 'a1', '--name', 'coder-2: fix bug']]);
    expect(calls.opencode).toEqual([['api', 'patch', '/api/session/ses_a1', '--data', JSON.stringify({ title: 'coder-2: fix bug' })]]);
  });

  test('an agent that is not opencode, or has no session yet, is named in Paseo only', async () => {
    const { namer, calls } = namerWith();
    const paseo = fakePaseo();
    paseo.addAgent('c1', { provider: 'claude' });
    paseo.addAgent('o1', { provider: 'opencode', sessionId: null });
    await namer.rename(paseo.api, { agentId: 'c1' }, 'a');
    await namer.rename(paseo.api, { agentId: 'o1' }, 'b');
    expect(calls.paseo).toHaveLength(2);
    expect(calls.opencode).toEqual([]);
  });

  test('a given provider and session skip the lookup', async () => {
    const { namer, calls } = namerWith();
    const paseo = fakePaseo();
    await namer.rename(paseo.api, { agentId: 'zz', provider: 'opencode', sessionId: 'ses_9' }, 'n');
    expect(calls.opencode[0][2]).toBe('/api/session/ses_9');
    expect(paseo.agents.size).toBe(0);
  });

  test('the same name twice is applied once; forget lets it be applied again; a different name is applied', async () => {
    const { namer, calls } = namerWith();
    const paseo = fakePaseo();
    const target = { agentId: 'a1', provider: 'claude', sessionId: null };
    await namer.rename(paseo.api, target, 'x');
    await namer.rename(paseo.api, target, 'x');
    expect(calls.paseo).toHaveLength(1);
    await namer.rename(paseo.api, target, 'y');
    namer.forget('a1');
    await namer.rename(paseo.api, target, 'y');
    expect(calls.paseo.map(c => c[4])).toEqual(['x', 'y', 'y']);
  });

  test('renames of one agent run in the order they were asked, so the last wins', async () => {
    const order: string[] = [];
    const namer = new Namer({
      paseo: async args => { await new Promise(resolve => setTimeout(resolve, order.length === 0 ? 20 : 0)); order.push(args[4]); },
      opencode: async () => {},
    });
    const paseo = fakePaseo();
    const target = { agentId: 'a1', provider: 'claude', sessionId: null };
    void namer.rename(paseo.api, target, 'first');
    await namer.rename(paseo.api, target, 'second');
    expect(order).toEqual(['first', 'second']);
  });

  test('a failure is logged, never thrown, and the name is tried again next time', async () => {
    const { namer, calls } = namerWith({ paseoError: new Error('no daemon'), opencodeError: new Error('no server') });
    const paseo = fakePaseo();
    const target = { agentId: 'a1', provider: 'opencode', sessionId: 'ses_1' };
    await expect(namer.rename(paseo.api, target, 'x')).resolves.toBeUndefined();
    expect(calls.log).toEqual(['could not name a1 "x": Paseo: no daemon; opencode: no server']);
    await namer.rename(paseo.api, target, 'x');
    expect(calls.paseo).toHaveLength(2);
    await flush();
  });

  test('does nothing when naming is off', async () => {
    const { namer, calls } = namerWith({ enabled: false });
    await namer.rename(fakePaseo().api, { agentId: 'a1', provider: 'claude', sessionId: null }, 'x');
    expect(calls.paseo).toEqual([]);
  });
});

describe('nameForTask', () => {
  const team = {
    id: 'guess', name: 'agent-teams', serverId: 'srv_1', workspaceId: 'w', directory: '/r', createdAt: 'now',
    members: [
      { label: 'orchestrator', serverId: 'srv_1', agentId: 'a-orc', provider: 'opencode', addedAt: 'now' },
      { label: 'coder-1', serverId: 'srv_1', agentId: 'a-c1', provider: 'opencode', addedAt: 'now' },
      { label: 'reviewer-1', serverId: 'srv_b', agentId: 'a-rv', provider: 'opencode', addedAt: 'now', host: 'b' },
    ],
  } as Team;
  const names: Array<[string, string]> = [];
  const recorder = { rename: async (_p: unknown, target: { agentId: string }, name: string) => { names.push([target.agentId, name]); } } as unknown as Namer;
  const send = (from: string, to: string, text: string) => nameForTask(recorder, { paseo: fakePaseo().api, team, from: { label: from, agentId: `a-${from === 'orchestrator' ? 'orc' : from}` }, to, text });

  test('the orchestrator sending a task is named from the project and the task, and the assignee from the task', () => {
    names.length = 0;
    send('orchestrator', 'coder-1', 'Fix the re-archive bug');
    expect(names).toEqual([['a-orc', 'Orchestrator: agent-teams · Fix the re-archive bug'], ['a-c1', 'coder-1: Fix the re-archive bug']]);
  });

  test('a member sending to a member names only the assignee; a report to the orchestrator names nobody', () => {
    names.length = 0;
    send('coder-1', 'orchestrator', 'Done: merged');
    expect(names).toEqual([]);
  });

  test('a member on another host keeps its name', () => {
    names.length = 0;
    send('orchestrator', 'reviewer-1', 'Review the PR');
    expect(names).toEqual([['a-orc', 'Orchestrator: agent-teams · Review the PR']]);
  });
});
