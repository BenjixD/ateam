import { describe, expect, test } from 'vitest';
import { applyProjectUpdate, emptyProject, projectSummary, renderProjectFile } from '../../server/projects';
import type { Team } from '../../server/projects';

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
