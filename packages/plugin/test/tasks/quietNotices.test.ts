// A notice carries no footer and no how-to-answer boilerplate: the rules for it are in the standing prompts every agent already has
// (the member's prompt, the orchestrator's prompt, agents/orchestrator.md, the team-status skill), so they survive a compaction or a restart.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { TEAM_EXTENSION_URI } from '../../server/protocol';
import { noticePrompt } from '../../server/tasks/notices';
import { buildTeamPrompt, NOTICE_RULES, PROGRESS_RULE } from '../../server/team/prompt';
import { harness, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());
const plugin = join(__dirname, '../..');
const read = (file: string) => readFileSync(join(plugin, file), 'utf8');
const sentTo = (label: string) => h.paseo.sends.filter(s => s.agentId === `a-${label}`).map(s => s.text);

describe('the notice itself', () => {
  test('a task for a member is its header and the task text, nothing after it (red before: a "First task_update ... Never answer only in the conversation" paragraph)', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'Fix the parser' });
    expect(sentTo('p1')).toEqual(['[task T-1 from orchestrator] Fix the parser']);
    await h.call('orchestrator', 'task_reply', { taskId: 'T-1', message: 'Also the lexer' });
    expect(sentTo('p1')[1]).toBe('[task T-1: new message from orchestrator] Also the lexer');
  });

  test('no notice says how to answer, however it is built', () => {
    const task = (state: string, to = 'p1', from = 'orchestrator') => ({ id: 'T-1', contextId: 'c', status: { state, message: { role: 'ROLE_AGENT', parts: [{ text: 'hello' }] } }, history: [{ role: 'ROLE_USER', parts: [{ text: 'hello' }] }], metadata: { [TEAM_EXTENSION_URI]: { teamId: 't', from, to } } }) as never;
    for (const label of ['p1', 'orchestrator']) {
      for (const state of ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING', 'TASK_STATE_COMPLETED', 'TASK_STATE_INPUT_REQUIRED']) {
        const text = noticePrompt(label, [task(state)]);
        expect(text).not.toMatch(/First task_update|Never answer only|Sent by the plugin|not typed by the user|do not acknowledge/);
      }
    }
  });
});

describe('the orchestrator wake', () => {
  test('a wake prompt is the notice lines alone: the [task ...] prefix is the marker, there is no footer (red before: it ended with "(Sent by the plugin, not typed by the user ...)")', async () => {
    h = harness(['p1']);
    h.store.update('guess', team => { team.orchestrator = { sessionId: 'ses_1', agentId: 'a-orchestrator', serverId: 'srv_1', adoptedAt: '2026-12-14T10:00:00Z', boundarySeq: 0 }; });
    h.paseo.addAgent('a-orchestrator', { sessionId: 'ses_1' });
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'PR 12 opened' });
    const text = await h.service.wakeNow('guess').then(() => sentTo('orchestrator').at(-1)!);
    expect(text).toMatch(/^\[task T-1 completed by p1\] PR 12 opened/);
    expect(text).not.toMatch(/Sent by the plugin|acknowledge|team_state/);
  });

  test('the plugin source no longer appends a footer to any prompt it queues', () => {
    expect(read('server/tasks/TaskService.ts')).not.toContain('Sent by the plugin');
    expect(read('server/tasks/notices.ts')).not.toContain('Never answer only');
  });
});

describe('the rule is in the standing instructions', () => {
  test('the orchestrator is told, once, that a notice is not the user and needs no acknowledgement, in its prompt, its agent file and the team-status skill', () => {
    expect(NOTICE_RULES).toContain('never the user\'s words');
    expect(NOTICE_RULES).toContain('needs no acknowledgement');
    expect(NOTICE_RULES).toContain('`team_state` has every member\'s task, branch, PR and the open decisions');
    for (const adopted of [false, true]) expect(buildTeamPrompt({ meta: { teamId: 't', label: 'orchestrator' }, teamFile: '/t/TEAM.md', templatesDir: '/templates', adopted })).toContain(NOTICE_RULES);
    expect(NOTICE_RULES).toContain('A task assigned to you (`[task T-n from <member>]`, sent by a member with `task_send`) is work, not a status notice: `task_update` it with state "working" first, then with state "completed"');
    expect(NOTICE_RULES).toContain('never only in the conversation');
    expect(read('agents/orchestrator.md')).not.toContain(NOTICE_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(NOTICE_RULES);
  });

  test('a member\'s prompt holds how to answer: working first, one-sentence completed, longer in a report file, never only in the conversation', () => {
    const prompt = buildTeamPrompt({ meta: { teamId: 't', label: 'coder-1' }, teamFile: '/t/TEAM.md', templatesDir: '/templates' });
    expect(prompt).toContain(PROGRESS_RULE);
    expect(prompt).toContain('task_update (taskId, state "completed", message = the result in one sentence of at most 200 characters');
    expect(prompt).toContain('never only in the conversation');
    expect(prompt).toMatch(/goes in a file at .*reports\/<taskId>-<your label>\.md/);
    const remote = buildTeamPrompt({ meta: { teamId: 't', label: 'coder-1' }, teamFile: '/t/TEAM.md', templatesDir: '/templates', remoteHost: 'b' });
    expect(remote).toContain('end your turn with your result as your final message');
  });
});
