import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'vitest';
import { projectUpdateTool } from '../../server/team/projectTool';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const run = (label: string, input: Record<string, unknown>) => {
  const tool = projectUpdateTool(h.store, undefined, () => new Date('2026-12-17T10:00:00Z'));
  const agent = hookAgent({ id: `a-${label}`, metadata: { team: { project: 'Guess', label } } });
  return tool.execute(tool.input.parse(input), { agent, paseo: h.paseo.api, signal: new AbortController().signal });
};

describe('project_update', () => {
  test('the orchestrator records the project; PROJECT.md is written beside TEAM.md; no input only reads', async () => {
    h = harness(['p1'], [member('p1')]);
    expect(readFileSync(h.store.projectFilePath('guess'), 'utf8')).toContain('Not recorded yet');
    const result = await run('orchestrator', { context: 'A number game', add: [{ kind: 'goal', text: 'Guess in 7 tries' }, { kind: 'outcome', text: 'A winner' }], why: 'the request' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Project updated: context set, added G1, added O1.');
    expect(h.team().project).toMatchObject({ context: 'A number game', goals: [{ id: 'G1', text: 'Guess in 7 tries' }], outcomes: [{ id: 'O1' }] });
    expect(readFileSync(h.store.projectFilePath('guess'), 'utf8')).toContain('- **G1** Guess in 7 tries');
    const read = await run('orchestrator', {});
    expect(read.text).not.toContain('Project updated');
    expect(read.text).toContain('Guess in 7 tries');
  });

  test('a change that cannot be made changes nothing; a member cannot call it', async () => {
    h = harness(['p1'], [member('p1')]);
    await run('orchestrator', { add: [{ kind: 'goal', text: 'One' }] });
    const failed = await run('orchestrator', { add: [{ kind: 'goal', text: 'Two' }], remove: ['G7'] });
    expect(failed).toMatchObject({ isError: true, text: expect.stringContaining('Not changed: remove G7') });
    expect(h.team().project!.goals.map(g => g.text)).toEqual(['One']);
    expect((await run('p1', { add: [{ kind: 'goal', text: 'Mine' }] })).text).toContain('Only the orchestrator');
  });
});
