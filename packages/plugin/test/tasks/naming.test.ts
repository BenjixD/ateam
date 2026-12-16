import { afterEach, describe, expect, test } from 'vitest';
import { nameForTask, type Namer } from '../../server/team/names';
import { harness, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h.cleanup());

describe('task_send renames', () => {
  test('the assignee is named from the task and the orchestrator from the project and the task, through the real tool', async () => {
    const names: Array<[string, string]> = [];
    const namer = { rename: async (_p: unknown, target: { agentId: string }, name: string) => { names.push([target.agentId, name]); } } as unknown as Namer;
    h = harness(['coder-1'], undefined, { service: { onSent: event => nameForTask(namer, event) } });

    const sent = await h.call('orchestrator', 'task_send', { to: 'coder-1', message: '# Meaningful agent names\nbody' });

    expect(sent.json).toEqual([expect.objectContaining({ to: 'coder-1' })]);
    expect(names).toEqual([['a-orchestrator', 'Orchestrator: Guess · Meaningful agent names'], ['a-coder-1', 'coder-1: Meaningful agent names']]);

    names.length = 0;
    await h.call('orchestrator', 'task_send', { messages: [{ to: 'coder-1', message: 'Review the PR' }] });
    expect(names.map(n => n[1])).toEqual(['Orchestrator: Guess · Review the PR', 'coder-1: Review the PR']);
  });

  test('a naming that throws does not stop the task from being sent', async () => {
    const log: string[] = [];
    h = harness(['coder-1'], undefined, { service: { onSent: () => { throw new Error('boom'); }, log: message => log.push(message) } });
    const sent = await h.call('orchestrator', 'task_send', { to: 'coder-1', message: 'Do it' });
    expect(sent.json[0].taskId).toBeTruthy();
    expect(log.join('\n')).toContain('naming after task');
  });
});
