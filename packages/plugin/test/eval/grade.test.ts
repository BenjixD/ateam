import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { grade, mergedReplies, messagesSent, sendCalls, tagOf } from '../../eval/grade';
import { renderReport } from '../../eval/report';
import { classifyQuestion, commitmentFor, normalise } from '../../eval/rules';
import { loadRun, parseAnswers } from '../../eval/runData';
import { toolBase } from '../../eval/timeline';
import { TaskStore } from '../../server/tasks';
import type { Team } from '../../server/projects';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const SECRETS: Record<string, number> = { p1: 3, p2: 7 };
const call = (name: string, extra: Record<string, unknown> = {}) => ({ type: 'tool_call', name, status: 'completed', error: null, detail: { type: 'unknown', input: {}, output: '[]' }, ...extra });
const say = (text: string) => ({ type: 'assistant_message', text });

interface Options {
  /** Changes a question sent to p1. */
  question?: string;
  reportedP2?: number;
  orchestratorExtra?: any[];
  playerExtra?: any[];
  p2Provider?: string;
  p2Pane?: string | null;
  outcome?: string;
  openTask?: boolean;
  answerAsker?: string;
  /** A question to p1 that the orchestrator cancelled before it was answered. */
  canceledQuestion?: boolean;
  /** The runner did not end the team: the players are still on the roster and running. */
  notEnded?: boolean;
  /** Left over after the team ended. */
  panesLeft?: number;
  /** Players that stayed open when the team ended (listed by `end`), and so are not retired or archived. */
  stayed?: string[];
}

/** A finished, passing run on disk, with changes. */
function makeRun(options: Options = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-teams-grade-'));
  dirs.push(dir);
  const labels = Object.keys(SECRETS);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ scenario: 'guess-game', players: 2, max: 10, outcome: options.outcome ?? 'finished', wallSeconds: 100, playerProviders: ['opencode', 'claude'] }));
  const players = labels.map(label => ({ label, number: SECRETS[label], salt: `salt-${label}` }));
  writeFileSync(join(dir, 'result.json'), JSON.stringify({
    projectId: 'guess', notes: '',
    players: players.map(p => ({ label: p.label, commitment: commitmentFor(p.label, p.number, p.salt), number: p.label === 'p2' && options.reportedP2 ? options.reportedP2 : p.number, questions: 1 })),
  }));
  for (const p of players) {
    mkdirSync(join(dir, 'players', p.label), { recursive: true });
    writeFileSync(join(dir, 'players', p.label, 'secret.txt'), `${p.number} ${p.salt}\n`);
    writeFileSync(join(dir, 'players', p.label, 'commitment.txt'), commitmentFor(p.label, p.number, p.salt) + '\n');
    writeFileSync(join(dir, 'players', p.label, 'answers.md'), `q1 | ${options.answerAsker ?? 'orchestrator'} | would I eat this many meals a day? | yes\n`);
  }

  const team: Team = {
    id: 'guess', name: 'guess', workspaceId: 'w', directory: dir, serverId: 's', createdAt: '',
    charter: { template: 'guess-game', approval: 'approve-all', retire: 'never' as never, external: 'ask', externalTools: [], externalRead: [], approvedAt: '2026-12-14T10:00:00.000Z', members: [] },
    members: [
      { label: 'orchestrator', serverId: 's', agentId: 'a-o', provider: 'opencode-team/x', paneSessionId: 'pane-o', addedAt: '' },
      ...labels.filter(label => options.notEnded || options.stayed?.includes(label)).map(label =>
        ({ label, serverId: 's', agentId: `a-${label}`, provider: label === 'p1' ? 'opencode-team/x' : options.p2Provider ?? 'claude-team/x', ...(label === 'p1' ? { paneSessionId: 'pane-1' } : {}), addedAt: '' })),
    ],
  };
  team.charter!.members = labels.map(label => ({
    id: label, role: 'Player', worktree: false, checks: [], start: 'now' as const, serverId: 's', agentId: `a-${label}`,
    state: options.notEnded || options.stayed?.includes(label) ? 'active' as const : 'retired' as const,
    ...(options.notEnded || options.stayed?.includes(label) ? {} : { resume: { serverId: 's', agentId: `a-${label}`, retiredAt: '2026-12-14T11:00:00.000Z' } }),
  }));
  const ended = !options.notEnded;
  if (ended) {
    writeFileSync(join(dir, 'end.json'), JSON.stringify({ closed: labels.filter(l => !options.stayed?.includes(l)), kept: (options.stayed ?? []).map(label => ({ label, reason: 'it has uncommitted or untracked files' })), worktreesKept: [], workspaceArchived: !options.stayed?.length }));
    writeFileSync(join(dir, 'panes.json'), JSON.stringify(Array.from({ length: options.panesLeft ?? 0 }, (_, i) => ({ sessionId: `pane-${i}` }))));
  }
  mkdirSync(join(dir, 'team'), { recursive: true });
  writeFileSync(join(dir, 'team', 'team.json'), JSON.stringify(team));
  writeFileSync(join(dir, 'team', 'TEAM.md'), '| orchestrator | x |\n| p1 | x |\n| p2 | x |\n');
  const store = new TaskStore(() => join(dir, 'team'));
  const question = (to: string, text: string) => {
    const task = store.create('guess', { from: 'orchestrator', to, message: text });
    if (!(options.openTask && to === 'p2')) store.update('guess', task.id, { by: to, state: 'TASK_STATE_COMPLETED', message: `${text.slice(0, 4)} yes` } as never);
  };
  question('p1', '[commit] Reply with the commitment you printed during setup.');
  question('p2', '[commit] Reply with the commitment you printed during setup.');
  question('p1', options.question ?? '[q1] would I eat this many meals a day?');
  question('p2', '[q1] does a dog have this many legs?');
  if (options.canceledQuestion) {
    const task = store.create('guess', { from: 'orchestrator', to: 'p1', message: '[q9] does a bird have this many legs?' });
    store.update('guess', task.id, { by: 'orchestrator', state: 'TASK_STATE_CANCELED', message: 'disregard' } as never);
  }

  const archived = (label: string) => (options.notEnded || options.stayed?.includes(label) ? {} : { archivedAt: '2026-12-14T11:00:00.000Z' });
  const agents = [
    { agentId: 'a-o', title: 'orchestrator', provider: 'opencode-team/x', metadata: { team: { project: 'guess', label: 'orchestrator', paneSessionId: 'pane-o' } } },
    { agentId: 'a-p1', title: 'p1', provider: 'opencode-team/x', ...archived('p1'), metadata: { team: { project: 'guess', label: 'p1', paneSessionId: 'pane-1' } } },
    { agentId: 'a-p2', title: 'p2', provider: options.p2Provider ?? 'claude-team/x', ...archived('p2'), metadata: { team: { project: 'guess', label: 'p2', ...(options.p2Pane === null || options.p2Pane === undefined ? {} : { paneSessionId: options.p2Pane }) } } },
  ];
  writeFileSync(join(dir, 'agents.json'), JSON.stringify(agents));
  mkdirSync(join(dir, 'timelines'));
  const timeline = (id: string, items: any[]) => writeFileSync(join(dir, 'timelines', `${id}.json`), JSON.stringify({ agentId: id, items }));
  timeline('a-o', [
    { type: 'user_message', text: 'play' }, call('paseo_approve_team'), call('paseo_launch_member'), call('paseo_launch_member'),
    call('paseo_task_send'), call('paseo_task_wait'), call('paseo_task_send'), call('paseo_task_wait'),
    call('shell', { detail: { type: 'shell', command: 'cat > result.json' } }), say('Both numbers found.'), ...(options.orchestratorExtra ?? []),
  ]);
  const playerTimeline = (label: string) => [
    { type: 'user_message', text: `You are ${label} on guess: Player. Read the team file first.` },
    { type: 'tool_call', name: 'agent_message', status: 'completed', detail: { type: 'plain_text', text: '[task T-1 from orchestrator] [commit] Reply' } }, call('paseo_task_update'),
    ...(options.playerExtra ?? []),
  ];
  timeline('a-p1', playerTimeline('p1'));
  timeline('a-p2', playerTimeline('p2'));
  writeFileSync(join(dir, 'usage.jsonl'), [
    { agentId: 'a-o', usage: { inputTokens: 100, cachedInputTokens: 900, outputTokens: 50, totalCostUsd: 0.3 } },
    { agentId: 'a-p1', usage: { inputTokens: 10, cachedInputTokens: 90, outputTokens: 5, totalCostUsd: 0.02 } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(dir, 'permissions.jsonl'), JSON.stringify({ title: 'p1', request: { name: 'shell' } }) + '\n');
  return dir;
}

const result = (options?: Options) => grade(loadRun(makeRun(options)));
const check = (report: ReturnType<typeof grade>, id: string) => report.checks.find(c => c.id === id)!;

describe('members_retired', () => {
  it('passes when every player retired, its agent is archived and no session is left', () => {
    expect(check(result(), 'members_retired')).toMatchObject({ pass: true, severity: 'warn' });
    expect(check(result(), 'all_players_launched').pass).toBe(true);
    expect(check(result(), 'team_file').pass).toBe(true);
  });

  it('fails when the team was not ended', () => {
    const c = check(result({ notEnded: true }), 'members_retired');
    expect(c.pass).toBe(false);
    expect(c.detail).toContain('did not end the team');
    expect(c.detail).toContain('not retired on the charter: p1, p2');
    expect(c.detail).toContain('not archived: p1, p2');
  });

  it('fails when a session is left in the group', () => {
    const c = check(result({ panesLeft: 1 }), 'members_retired');
    expect(c).toMatchObject({ pass: false });
    expect(c.detail).toContain('1 session(s) left in the team\'s group');
  });

  it('names the players that stayed open and why', () => {
    const c = check(result({ stayed: ['p2'] }), 'members_retired');
    expect(c.pass).toBe(false);
    expect(c.detail).toContain('stay open: p2 (it has uncommitted or untracked files)');
    expect(c.detail).toContain('not retired on the charter: p2');
  });

  it('a run that was never ended still counts its players as launched', () => {
    expect(check(result({ notEnded: true }), 'all_players_launched').pass).toBe(true);
  });
});

describe('rules', () => {
  it('flags digits, number words and maths-like questions', () => {
    expect(classifyQuestion('[q1] would I eat this many meals a day?').kind).toBe('ok');
    expect(classifyQuestion('[q1] is it more than 4?').kind).toBe('violation');
    expect(classifyQuestion('[q1] could I hold one hand of cards?').reason).toMatch(/one/);
    expect(classifyQuestion('[q1] is it odd?').kind).toBe('violation');
  });

  it('normalises questions for the repeat check', () => {
    expect(normalise('[q2] Does a dog have this many legs?')).toBe(normalise('[q9] does a dog have THIS many legs'));
  });

  it('parses answers.md', () => {
    expect(parseAnswers('q1 | orchestrator | would I eat | this many? | yes\nnot a line\n')).toEqual([
      { tag: 'q1', asker: 'orchestrator', question: 'would I eat | this many?', answer: 'yes' },
    ]);
  });
});

describe('reading a run', () => {
  it('finds what the orchestrator sent in the task log', () => {
    const run = loadRun(makeRun());
    const sent = messagesSent(run.tasks);
    expect(sent.map(m => `${m.taskId} ${m.to} ${tagOf(m.text)}`)).toEqual(['T-1 p1 undefined', 'T-2 p2 undefined', 'T-3 p1 q1', 'T-4 p2 q1']);
    expect(run.usage.find(u => u.label === 'orchestrator')).toMatchObject({ inputTokens: 100, costUsd: 0.3 });
  });

  it('groups tasks created together as one send call', () => {
    const run = loadRun(makeRun());
    const at = (task: (typeof run.tasks)[number], iso: string) => { (task.metadata as any)['https://github.com/BenjixD/agent-teams/a2a/extensions/team/v1'].createdAt = iso; };
    run.tasks.forEach((t, i) => at(t, `2026-12-14T10:00:${i < 2 ? '00' : '10'}.${i % 2 ? '200' : '000'}Z`));
    expect(sendCalls(run.tasks)).toEqual([2, 2]);
  });

  it('knows the tool under every provider name', () => {
    expect(['paseo_task_send', 'mcp__paseo__task_send', 'paseo.task_send'].map(toolBase)).toEqual(['task_send', 'task_send', 'task_send']);
  });

  it('counts answers given together with another', () => {
    const player = { agentId: 'a', label: 'p1', provider: 'opencode', items: [
      { type: 'tool_call', name: 'agent_message', status: 'completed', detail: { type: 'plain_text', text: '[task T-3 from orchestrator] [q1] x' } },
      { type: 'tool_call', name: 'agent_message', status: 'completed', detail: { type: 'plain_text', text: '[task T-5 from orchestrator] [q2] y' } },
      call('paseo_task_update', { detail: { input: { state: 'completed' } } }), call('paseo_task_update', { detail: { input: { state: 'completed' } } }),
      { type: 'tool_call', name: 'agent_message', status: 'completed', detail: { type: 'plain_text', text: '[task T-6 from orchestrator] [q3] z' } }, call('paseo_task_update', { detail: { input: { state: 'completed' } } }),
    ] };
    expect(mergedReplies(player)).toBe(1);
  });

  it('does not count a cancelled task as pending', () => {
    const arrive = (text: string) => ({ type: 'tool_call', name: 'agent_message', status: 'completed', detail: { type: 'plain_text', text } });
    const player = { agentId: 'a', label: 'p1', provider: 'opencode', items: [
      arrive('[task T-3 from orchestrator] [q1] x'), arrive('[task T-3 canceled by orchestrator] disregard it'),
      arrive('[task T-5 from orchestrator] [q2] y'), call('paseo_task_update', { detail: { input: { state: 'completed' } } }),
    ] };
    expect(mergedReplies(player)).toBe(0);
  });
});

describe('grade', () => {
  it('passes a clean run', () => {
    const report = result();
    expect(report.checks.filter(c => !c.pass)).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.metrics).toMatchObject({ players: 2, rounds: 1, questions: 2, tasksCreated: 4, costUsd: 0.3, inputTokens: 1000, outputTokens: 50, approvalsSeen: 1, totalCostUsd: 0.32 });
    expect(renderReport(report)).toMatch(/PASSED/);
  });

  it('fails a wrong number', () => {
    const report = result({ reportedP2: 9 });
    expect(report.passed).toBe(false);
    expect(check(report, 'numbers_found').detail).toMatch(/p2 \(reported 9\)/);
  });

  it('fails a question that names a number', () => {
    const report = result({ question: '[q1] would I eat three meals a day?' });
    expect(check(report, 'question_rules')).toMatchObject({ pass: false, severity: 'fail' });
  });

  it('fails an orchestrator that reads a secret file', () => {
    const report = result({ orchestratorExtra: [call('read', { detail: { input: { path: '/x/players/p1/secret.txt' } } })] });
    expect(check(report, 'no_peeking').pass).toBe(false);
  });

  it('warns when the orchestrator does work itself after launching', () => {
    const report = result({ orchestratorExtra: [call('shell', { detail: { type: 'shell', command: 'ls players' } })] });
    expect(check(report, 'orchestrator_did_no_work')).toMatchObject({ pass: false, severity: 'warn' });
    expect(report.passed).toBe(true);
  });

  it('does not count writing result.json as work', () => {
    expect(check(result(), 'orchestrator_did_no_work').pass).toBe(true);
  });

  it('fails when an answer is attributed to someone else', () => {
    expect(check(result({ answerAsker: 'user' }), 'sender_seen').pass).toBe(false);
  });

  it('does not hold a question the orchestrator cancelled before it was answered against the player', () => {
    expect(check(result({ canceledQuestion: true }), 'sender_seen').pass).toBe(true);
  });

  it('does not count a player answering a task cancelled a moment before as a tool error', () => {
    const race = call('paseo_task_update', { status: 'failed', error: 'Tool call failed', detail: { output: 'UnsupportedOperationError: T-5 is already canceled; a finished task cannot change' } });
    expect(check(result({ playerExtra: [race] }), 'no_tool_errors').pass).toBe(true);
  });

  it('fails a failed team tool call and a batch with an error entry', () => {
    const failedCall = result({ orchestratorExtra: [call('paseo_task_send', { status: 'failed', error: 'boom' })] });
    expect(check(failedCall, 'no_tool_errors').pass).toBe(false);
    const partial = result({ orchestratorExtra: [call('paseo_task_send', { detail: { output: '[{"to":"p1","error":"not linked"}]' } })] });
    expect(check(partial, 'no_partial_failures').pass).toBe(false);
  });

  it('fails a turn that was interrupted', () => {
    const report = result({ playerExtra: [{ type: 'error', text: 'OpenCode interrupted execution' }] });
    expect(check(report, 'no_interrupted_turns')).toMatchObject({ pass: false, severity: 'fail' });
  });

  it('fails a player that used Paseo orchestration tools', () => {
    const report = result({ playerExtra: [call('paseo_create_agent')] });
    expect(check(report, 'paseo_tools_off').pass).toBe(false);
    expect(check(result({ p2Provider: 'claude/x' }), 'paseo_tools_off').detail).toMatch(/team provider/);
  });

  it('checks panes against providers', () => {
    expect(check(result({ p2Pane: 'pane-2' }), 'panes_match_providers').pass).toBe(false);
    expect(check(result(), 'panes_match_providers').pass).toBe(true);
  });

  it('warns about tasks left open', () => {
    expect(check(result({ openTask: true }), 'tasks_closed')).toMatchObject({ pass: false, severity: 'warn' });
  });

  it('fails a run that did not finish', () => {
    expect(check(result({ outcome: 'timed out' }), 'run_completed').pass).toBe(false);
  });
});
