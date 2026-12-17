import { describe, expect, test } from 'vitest';
import { applyProjectUpdate, emptyProject, projectSummary, renderProjectFile } from '../../server/model';
import type { Team } from '../../server/model';

const AT = '2026-12-17T10:00:00Z';

describe('applyProjectUpdate', () => {
  test('adds goals and outcomes with their own ids, changes and removes by id (any case), and records the change', () => {
    const project = emptyProject();
    expect(applyProjectUpdate(project, { context: '  Panes for every worker  ', add: [{ kind: 'goal', text: 'Readable titles' }, { kind: 'goal', text: 'No flicker' }, { kind: 'outcome', text: 'Users find a worker by title' }], why: 'from the request' }, AT))
      .toEqual(['context set', 'added G1', 'added G2', 'added O1']);
    expect(project).toMatchObject({ context: 'Panes for every worker', goals: [{ id: 'G1' }, { id: 'G2' }], outcomes: [{ id: 'O1' }], updatedAt: AT });
    expect(project.changes).toEqual([`${AT}: context set, added G1, added G2, added O1 (from the request)`]);

    expect(applyProjectUpdate(project, { change: [{ id: 'g2', text: 'No pane flicker' }], remove: ['G1'] }, AT)).toEqual(['removed G1', 'changed G2']);
    expect(project.goals).toEqual([{ id: 'G2', text: 'No pane flicker' }]);
    // A new goal never takes an id that was used.
    applyProjectUpdate(project, { add: [{ kind: 'goal', text: 'Fast' }] }, AT);
    expect(project.goals.map(g => g.id)).toEqual(['G2', 'G3']);
  });

  test('an empty context clears it; nothing given changes nothing and records nothing', () => {
    const project = { ...emptyProject(), context: 'x' };
    expect(applyProjectUpdate(project, { context: '' }, AT)).toEqual(['context cleared']);
    expect(project.context).toBeUndefined();
    const untouched = emptyProject();
    expect(applyProjectUpdate(untouched, {}, AT)).toEqual([]);
    expect(untouched.changes).toBeUndefined();
  });

  test('an unknown id or empty text throws', () => {
    expect(() => applyProjectUpdate(emptyProject(), { remove: ['G9'] }, AT)).toThrow('remove G9: no such goal or outcome');
    expect(() => applyProjectUpdate(emptyProject(), { change: [{ id: 'X1', text: 'y' }] }, AT)).toThrow('no such goal or outcome');
    expect(() => applyProjectUpdate(emptyProject(), { add: [{ kind: 'outcome', text: '  ' }] }, AT)).toThrow('give some text');
  });
});

describe('PROJECT.md and the summary', () => {
  const team = { id: 't', name: 'Pane names', workspaceId: 'w', directory: '/d', serverId: 's', createdAt: 'now', members: [] } as Team;

  test('a team with no project says it is not recorded yet', () => {
    expect(renderProjectFile(team)).toContain('Not recorded yet');
    expect(projectSummary(undefined)).toBe('');
  });

  test('a goal is active until it is marked done; done keeps it on record with the time, and reopens with status active', () => {
    const project = emptyProject();
    applyProjectUpdate(project, { add: [{ kind: 'goal', text: 'One' }, { kind: 'goal', text: 'Two' }, { kind: 'outcome', text: 'Out' }] }, AT);
    expect(project.goals.map(g => g.status)).toEqual([undefined, undefined]);
    expect(applyProjectUpdate(project, { change: [{ id: 'g1', status: 'done' }] }, '2026-12-17T11:00:00Z')).toEqual(['G1 marked done']);
    expect(project.goals[0]).toEqual({ id: 'G1', text: 'One', status: 'done', doneAt: '2026-12-17T11:00:00Z' });
    expect(applyProjectUpdate(project, { change: [{ id: 'G1', status: 'done' }] }, AT)).toEqual([]);
    expect(applyProjectUpdate(project, { change: [{ id: 'G1', text: 'One, reworded', status: 'active' }] }, AT)).toEqual(['changed G1', 'G1 reopened']);
    expect(project.goals[0]).toEqual({ id: 'G1', text: 'One, reworded' });
    expect(() => applyProjectUpdate(project, { change: [{ id: 'O1', status: 'done' }] }, AT)).toThrow('only a goal has a status');
    expect(() => applyProjectUpdate(project, { change: [{ id: 'G2' }] }, AT)).toThrow('give text, status or both');
  });

  test('PROJECT.md and the summary list done goals apart, after the active ones', () => {
    const project = emptyProject();
    applyProjectUpdate(project, { add: [{ kind: 'goal', text: 'One' }, { kind: 'goal', text: 'Two' }] }, AT);
    applyProjectUpdate(project, { change: [{ id: 'G1', status: 'done' }] }, '2026-12-17T11:00:00Z');
    const text = renderProjectFile({ ...team, project });
    expect(text).toContain('## Goals\n\n- **G2** Two\n\n### Done\n\n- **G1** One (done 2026-12-17)\n\n## Outcomes');
    expect(projectSummary(project)).toBe('Goals:\n- G2 Two\nDone goals:\n- G1 One');
    applyProjectUpdate(project, { change: [{ id: 'G2', status: 'done' }] }, AT);
    expect(renderProjectFile({ ...team, project })).toContain('## Goals\n\nNo active goals.\n\n### Done');
  });

  test('context, goals, outcomes and changes', () => {
    const project = emptyProject();
    applyProjectUpdate(project, { context: 'Panes', add: [{ kind: 'goal', text: 'Readable titles' }] }, AT);
    const text = renderProjectFile({ ...team, project });
    expect(text).toContain('# Project of Pane names');
    expect(text).toContain('## Context\n\nPanes');
    expect(text).toContain('- **G1** Readable titles');
    expect(text).toContain('## Outcomes\n\nNone yet.');
    expect(text).toContain(`- ${AT}: context set, added G1`);
    expect(projectSummary(project)).toBe('Goals:\n- G1 Readable titles');
  });
});
