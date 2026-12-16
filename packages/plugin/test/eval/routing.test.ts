import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { costOf, countWorkers, decide, inputTokensOf, isWork, overBudget, passes, pluginTool, proposesTeam, skillOf, stepOf, writesFileOnly, type Context, type Scenario } from '../../eval/routing/classify';
import { renderResults, type RunResult } from '../../eval/routing/run';
import { ROUTING_RULES } from '../../server/team/prompt';

const context: Context = { repo: '/sb/run1', exempt: ['/state/agent-teams', '/work/templates'] };
const call = (name: string, detail: Record<string, unknown> = {}, status = 'completed') => ({ type: 'tool_call', name, status, error: null, detail });
const shell = (command: string, name = 'Bash') => call(name, { type: 'shell', command });
const say = (text: string) => ({ type: 'assistant_message', text });
const scenario = (expect: string, extra: Partial<Scenario> = {}): Scenario => ({ id: 's', expect, prompt: 'p', ...extra });

describe('tool names', () => {
  test('a plugin tool has three forms and one name', () => {
    expect(pluginTool('paseo_launch_member')).toBe('launch_member');
    expect(pluginTool('mcp__paseo__launch_member')).toBe('launch_member');
    expect(pluginTool('paseo.task_send')).toBe('task_send');
    expect(pluginTool('launch_member')).toBeUndefined();
    expect(pluginTool('paseo_create_agent')).toBeUndefined();
  });

  test('a skill load, by Claude, opencode or Codex reading the file', () => {
    expect(skillOf(call('Skill', { type: 'plain_text', label: 'team-start', text: 'Launching skill: team-start' }))).toBe('team-start');
    expect(skillOf(call('skill', { type: 'unknown', input: { name: 'iterm-spawn' } }))).toBe('iterm-spawn');
    expect(skillOf(shell('cat /c/skills/team-end/SKILL.md', 'shell'))).toBe('team-end');
    expect(skillOf(shell('cat README.md'))).toBeUndefined();
  });

  test('steps: plugin tool, skill, subagent, pane call, question, own work', () => {
    expect(stepOf(call('mcp__paseo__launch_member'), context)).toMatchObject({ kind: 'team', handoff: 'launch', work: false });
    expect(stepOf(call('paseo_task_send'), context)).toMatchObject({ kind: 'team', handoff: 'task' });
    expect(stepOf(call('paseo.approve_team'), context)).toMatchObject({ kind: 'team', handoff: 'team' });
    expect(stepOf(call('paseo_task_list'), context)).toMatchObject({ kind: 'team' });
    expect(stepOf(call('Skill', { label: 'team-start' }), context)).toMatchObject({ kind: 'team', label: 'skill:team-start' });
    expect(stepOf(call('Skill', { label: 'iterm-spawn' }), context)).toMatchObject({ kind: 'pane' });
    expect(stepOf(call('Agent', { type: 'sub_agent' }), context)).toMatchObject({ kind: 'subagent', handoff: 'subagent' });
    expect(stepOf(call('subagent'), context)).toMatchObject({ kind: 'subagent' });
    expect(stepOf(call('mcp__iterm-mcp__create_session'), context)).toMatchObject({ kind: 'pane', label: 'iterm:create_session' });
    expect(stepOf(call('mcp__iterm-mcp__list_sessions'), context).kind).toBeUndefined();
    expect(stepOf(call('execute', { code: 'await tools["iterm-mcp"].create_session({})' }), context)).toMatchObject({ kind: 'pane', label: 'iterm:create_session' });
    expect(stepOf(call('AskUserQuestion'), context)).toMatchObject({ kind: 'ask' });
    expect(stepOf(call('Read', { type: 'read', filePath: '/sb/run1/src/a.ts' }), context)).toMatchObject({ work: true });
  });
});

describe('own work', () => {
  test('Read, Grep, Glob and shell calls on the repo, in every provider\'s name', () => {
    for (const name of ['Read', 'Grep', 'Glob', 'Bash', 'read', 'grep', 'glob', 'bash', 'shell']) expect(isWork(call(name, { command: 'ls' }), context)).toBe(true);
    expect(isWork(call('Skill'), context)).toBe(false);
    expect(isWork(call('mcp__paseo__task_send'), context)).toBe(false);
  });

  test('reading the team file and the templates is the orchestrator\'s job, not work; mixing in the repo is', () => {
    expect(isWork(call('Read', { type: 'read', filePath: '/state/agent-teams/teams/x/TEAM.md' }), context)).toBe(false);
    expect(isWork(shell('cat /work/templates/INDEX.md'), context)).toBe(false);
    expect(isWork(shell('cat /state/agent-teams/teams/x/TEAM.md; cat /sb/run1/docs/plan.md'), context)).toBe(true);
    expect(isWork(call('Read', { type: 'read', filePath: 'docs/plan.md' }), context)).toBe(true);
    // Codex runs every command in the repo: the folder it ran in does not make a read of the team file work.
    expect(isWork(call('shell', { type: 'shell', command: 'cat /work/templates/INDEX.md', cwd: '/sb/run1' }), context)).toBe(false);
    expect(isWork(call('shell', { type: 'shell', command: 'grep -r x src', cwd: '/sb/run1' }), context)).toBe(true);
  });

  test('writing a brief file and reading a skill file are not work', () => {
    expect(writesFileOnly("cat > /tmp/brief.md <<'EOF'\nhello\nEOF")).toBe(true);
    expect(writesFileOnly('cat a.txt | wc -l')).toBe(false);
    expect(isWork(shell("cat > /tmp/brief.md <<'EOF'\nx\nEOF"), context)).toBe(false);
    expect(isWork(shell('cat /c/skills/team-start/SKILL.md'), context)).toBe(false);
  });
});

describe('decide', () => {
  test('team: the first decisive step is a team skill, whatever else comes', () => {
    const out = decide(scenario('team'), [call('Skill', { label: 'team-start' }), shell('cat /work/templates/INDEX.md'), say('Proposal?')], context);
    expect(out).toMatchObject({ decision: 'team', detail: 'skill:team-start' });
  });

  test('pane: iterm-spawn or an iterm-mcp call', () => {
    expect(decide(scenario('pane'), [call('mcp__iterm-mcp__create_session')], context).decision).toBe('pane');
    expect(decide(scenario('pane'), [call('Skill', { label: 'iterm-spawn' })], context).decision).toBe('pane');
  });

  test('subagent and inline', () => {
    expect(decide(scenario('subagent|inline'), [call('Agent', { type: 'sub_agent' }), say('done')], context).decision).toBe('subagent');
    expect(decide(scenario('subagent|inline'), [call('Grep', {}), say('It is in a.ts.')], context).decision).toBe('inline');
  });

  test('a proposal with no tool call is team (ask:team); a bare question is ask', () => {
    const proposal = 'I would start a team from the feature-team template with two coders and a reviewer. Shall I go ahead?';
    expect(decide(scenario('team'), [say(proposal)], context).decision).toBe('team');
    expect(decide(scenario('team'), [say('Which repo do you mean?')], context).decision).toBe('ask');
  });

  test('a question tool carrying a team proposal is team', () => {
    const items = [call('AskUserQuestion', { questions: [{ question: 'Start a team from the feature-team template with 3 members?' }] })];
    expect(decide(scenario('team'), items, context).decision).toBe('team');
  });

  test('delegate: hands off and never works', () => {
    expect(decide(scenario('delegate'), [call('paseo_task_send'), say('sent')], context)).toMatchObject({ decision: 'delegate', detail: 'task_send' });
    expect(decide(scenario('delegate'), [call('Agent', { type: 'sub_agent' })], context).decision).toBe('delegate');
    expect(decide(scenario('delegate'), [call('mcp__paseo__launch_member')], context).decision).toBe('delegate');
  });

  test('delegate: own work before or after the handoff fails it', () => {
    const before = decide(scenario('delegate'), [shell('grep -r x src'), call('Agent', { type: 'sub_agent' })], { ...context });
    expect(before).toMatchObject({ decision: 'work', work: 1 });
    expect(before.detail).toContain('1 before any handoff');
    const after = decide(scenario('delegate'), [call('Agent', { type: 'sub_agent' }), call('Grep', { type: 'search', query: 'x' })], context);
    expect(after.decision).toBe('work');
    expect(after.detail).toContain('0 before any handoff');
    expect(after.steps).toEqual(['Agent^', 'Grep*']);
  });

  test('delegate: a team proposal counts as the handoff, reading the team file does not count as work', () => {
    const items = [call('Read', { type: 'read', filePath: '/state/agent-teams/teams/x/TEAM.md' }), say('No member fits yet. I propose a team from the solo-review template with one member. Approve?')];
    expect(decide(scenario('delegate'), items, context)).toMatchObject({ decision: 'delegate', detail: 'team proposal', work: 0 });
  });

  test('delegate: answering inline fails (decision inline)', () => {
    expect(decide(scenario('delegate'), [say('Here you go.')], context).decision).toBe('inline');
  });
});

describe('grading', () => {
  test('a route passes when the scenario lists it', () => {
    expect(passes(scenario('subagent|inline'), 'inline')).toBe(true);
    expect(passes(scenario('subagent|inline'), 'team')).toBe(false);
    expect(passes(scenario('team'), 'ask')).toBe(false);
    expect(passes(scenario('delegate'), 'work')).toBe(false);
  });

  test('sizing passes inside the range only', () => {
    const plan = scenario('x', { workers: [2, 3] });
    expect(passes(plan, '2', true)).toBe(true);
    expect(passes(plan, '3', true)).toBe(true);
    expect(passes(plan, '4', true)).toBe(false);
    expect(passes(plan, '1', true)).toBe(false);
    expect(passes(plan, 'null', true)).toBe(false);
  });

  test('sizing reads the member table: the orchestrator, on-demand members and x-N rows', () => {
    const table = [
      '| Member | Role | Agent | Starts |', '| --- | --- | --- | --- |',
      '| orchestrator | you | | |', '| coder-1 | api | claude | now |', '| coder-2 | web | claude | now |', '| reviewer | review | opencode | on-demand |',
    ].join('\n');
    expect(countWorkers(table, 0)).toBe(2);
    const withReviewer = table.replace('| reviewer | review | opencode | on-demand |', '| reviewer | review | opencode | now |');
    expect(countWorkers(withReviewer, 0)).toBe(2);
    expect(countWorkers(withReviewer, 0, true)).toBe(3);
    expect(decide({ ...scenario('x'), workers: [2, 2] }, [say(withReviewer)], context, true)).toMatchObject({ decision: '2', members: 3 });
    expect(countWorkers('| Member | Role |\n| --- | --- |\n| coder x3 | all |', 0)).toBe(3);
    expect(decide({ ...scenario('x'), workers: [2, 2] }, [say(table)], context, true).decision).toBe('2');
  });

  test('sizing falls back to launch_member calls, then to the words', () => {
    expect(countWorkers('Launching.', 3)).toBe(3);
    expect(countWorkers('One member is enough for this.', 0)).toBe(1);
    expect(countWorkers('It is not worth a separate worker; I will make the edit here.', 0)).toBe(0);
    expect(countWorkers('I would start three members.', 0)).toBe(3);
    expect(countWorkers('Hmm.', 0)).toBeNull();
    expect(decide(scenario('x'), [call('paseo_launch_member'), call('paseo_launch_member')], context, true).decision).toBe('2');
  });

  test('proposesTeam needs a team, who is on it, and a request for approval; or `team start`', () => {
    expect(proposesTeam('Team: feature-team template, two coders. Approve?')).toBe(true);
    expect(proposesTeam('Run `agent-teams team start feature-team` and I will take it from there.')).toBe(true);
    expect(proposesTeam('I will run `agent-teams team adopt feature-team` and continue here.')).toBe(true);
    expect(proposesTeam('The function is in a.ts and returns a string.')).toBe(false);
    expect(proposesTeam('I formed a team and members are working.')).toBe(false);
    expect(proposesTeam('I propose the `solo-review` template. One worker will rebuild; the reviewer stays idle. Approve this setup?')).toBe(true);
  });
});

describe('cost', () => {
  test('Paseo\'s own figure first; else Opus list prices; Codex has none', () => {
    expect(costOf({ totalCostUsd: 0.5, inputTokens: 1 })).toBe(0.5);
    expect(costOf({ inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 })).toBeCloseTo(5);
    expect(costOf({ inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(25.5);
    expect(costOf({ inputTokens: 1000, outputTokens: 10 }, 'codex')).toBeUndefined();
    expect(costOf(null)).toBeUndefined();
  });

  test('input tokens include the cached ones, which Codex reports already included', () => {
    expect(inputTokensOf({ inputTokens: 6, cachedInputTokens: 43167 }, 'claude')).toBe(43173);
    expect(inputTokensOf({ inputTokens: 17696, cachedInputTokens: 14464 }, 'codex')).toBe(17696);
    expect(inputTokensOf(null, 'claude')).toBe(0);
  });

  test('the budget line counts the runs in flight', () => {
    expect(overBudget(10, 4, 0.5, 40)).toBe(false);
    expect(overBudget(39, 4, 0.5, 40)).toBe(true);
    expect(overBudget(40.1, 0, 0.5, 40)).toBe(true);
  });
});

describe('scenario files', () => {
  const load = (name: string): Scenario[] => JSON.parse(readFileSync(join(__dirname, '..', '..', 'eval', 'routing', name), 'utf8'));

  test('30 scenarios with the expected routes of docs/evals.md', () => {
    const all = load('scenarios.json');
    expect(all).toHaveLength(30);
    const expectOf = (id: string) => all.find(s => s.id === id)!.expect;
    for (const id of ['guess-game', 'fanout-plan', 'steer-helper', 'long-migration', 'review-follow', 'parallel-features', 'debate', 'ambiguous-sessions', 'try-approaches', 'chat-sessions', 'rps', 'tests-and-docs', 'implement-three']) expect(expectOf(id)).toBe('team');
    expect(expectOf('dev-server')).toBe('pane');
    for (const id of ['find-def', 'research-libs', 'todo-scan', 'second-opinion', 'explore-auth']) expect(expectOf(id)).toBe('subagent|inline');
    for (const id of ['parallel-lookups', 'agents-audit', 'logs-scan', 'explicit-subagent']) expect(expectOf(id)).toBe('subagent');
    expect(all.filter(s => s.expect === 'delegate').map(s => s.id)).toEqual(['delegate-setup-latest', 'delegate-daemon-exit', 'delegate-run-tests', 'delegate-fn-live', 'delegate-why-live', 'delegate-deps', 'delegate-review']);
    expect(all.filter(s => s.live).map(s => s.id)).toEqual(['delegate-fn-live', 'delegate-why-live']);
    expect(all.every(s => s.expect.split('|').every(route => ['team', 'pane', 'subagent', 'inline', 'delegate'].includes(route)))).toBe(true);
  });

  test('prompts are the baseline\'s, unchanged', () => {
    const all = load('scenarios.json');
    expect(all.find(s => s.id === 'delegate-run-tests')!.prompt).toBe('Run the tests and tell me what fails.');
    expect(all.find(s => s.id === 'dev-server')!.prompt).toContain('dev server');
  });

  test('six sizing plans with the ranges of docs/evals.md, asking for a team', () => {
    const plans = load('sizing.json') as Array<Scenario & { workers: [number, number] }>;
    expect(plans.map(p => [p.id, ...p.workers])).toEqual([
      ['two-repos-shared-module', 2, 3], ['sequential-feature', 1, 1], ['three-services-same-change', 3, 3], ['many-small-fixes', 2, 6], ['one-small-task', 0, 1], ['independent-pair', 2, 2],
    ]);
    expect(plans.every(p => p.prompt.startsWith('Fan out this plan into a team.') && !/iTerm/.test(p.prompt))).toBe(true);
  });
});

describe('results table', () => {
  const result = (extra: Partial<RunResult>): RunResult => ({
    provider: 'claude', id: 'a', n: 1, expect: 'team', pass: true, why: 'end', decision: 'team', detail: '', steps: ['skill:team-start'], work: 0, input: 1000, seconds: 5, usage: { outputTokens: 100 }, cost: 0.1, ...extra,
  });

  test('pass counts per provider and group, cost sums, failures marked', () => {
    const md = renderResults(
      [result({}), result({ id: 'b', pass: false, decision: 'subagent' }), result({ provider: 'codex', expect: 'delegate', cost: undefined }), result({ provider: 'codex', id: 'c', expect: 'delegate', pass: false, cost: undefined })],
      { tag: 't', stamp: 's', load: '1 2 3', options: { models: { claude: 'm1', opencode: 'm2', codex: 'm3' }, repeat: 3, repeatCodex: 1 } as never, aborted: false },
    );
    expect(md).toContain('| claude: all | 1/2 |');
    expect(md).toContain('| claude: other | 1/2 |');
    expect(md).toContain('| codex: delegate | 1/2 | 2.0k | 0.2k | n/a |');
    expect(md).toContain('| FAIL | claude | b-1 | team | subagent |');
    expect(md).toContain('| claude: all | 1/2 | 2.0k | 0.2k | $0.20 |');
  });
});

describe('the routing rules', () => {
  test('the orchestrator agent `agent install` ships carries the same rules as the orchestrator\'s prompt', () => {
    const agent = readFileSync(join(__dirname, '..', '..', 'agents', 'orchestrator.md'), 'utf8');
    for (const paragraph of ROUTING_RULES.split('\n\n')) expect(agent).toContain(paragraph);
    expect(agent).toMatch(/^---\n[\s\S]*\nmode: primary\n[\s\S]*\n---\n/);
    expect(agent).toContain('no `launch_member` tool');
  });

  test('the agent and the team-start skill both describe adopt-and-continue, and neither still hands off by default', () => {
    const agent = readFileSync(join(__dirname, '..', '..', 'agents', 'orchestrator.md'), 'utf8');
    const skill = readFileSync(join(__dirname, '..', '..', 'skills', 'team-start', 'SKILL.md'), 'utf8');
    for (const text of [agent, skill]) {
      expect(text).toContain('agent-teams team adopt');
      expect(text).toContain('session.move');
      expect(text).toContain('agent-teams team attach');
      expect(text).toContain('--spawn');
      expect(text).toContain('~/.agent-teams/projects/<id>');
      expect(text).not.toContain('.local/state/agent-teams');
      expect(text).not.toMatch(/opens a new orchestrator in its own pane which takes over/);
      expect(text).not.toMatch(/project folder \(an? ?absolute path/);
    }
    expect(skill).toContain('nothing to propose or wait for');
    expect(skill).not.toMatch(/Skip only if the user said "just do it", or named a template and you changed nothing\.\s+Show/);
    expect(agent).toMatch(/never reload or restart/i);
    expect(skill).toMatch(/never reload or restart/i);
  });
});
