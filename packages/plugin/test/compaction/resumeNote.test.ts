// The resume note (S-E): a fixed note of six fields, written from what the plugin records, small, and the same for the same records.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { toTaskState } from '../../server/protocol';
import { RESUME_NOTE_MAX_BYTES, resumeNote, type NoteInput } from '../../server/compaction';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
beforeEach(() => { h = harness(['coder', 'other'], [member('coder'), member('other')]); });
afterEach(() => h.cleanup());

const NOW = new Date('2026-12-20T12:34:56Z');
const finish = (id: string, by: string, message: string) => h.service.store.update('guess', id, { by, state: toTaskState('completed' as never), message });
const input = (label = 'coder', extra: Partial<NoteInput> = {}): NoteInput => ({
  team: { ...h.team(), project: { goals: [{ id: 'G1', text: 'Keep the pilot team cheap and safe' }, { id: 'G2', text: 'Ship the sidebar', status: 'done' }], outcomes: [] } },
  label, tasks: h.service.store.list('guess'), records: { decisions: [], followUps: [], mergeOrder: [] }, folder: '/teams/guess', now: NOW, ...extra,
});

describe('the resume note', () => {
  test('has the six fields in a fixed order, under a heading that says whose it is and when it was written', () => {
    const lines = resumeNote(input()).split('\n');
    expect(lines[0]).toBe('## Resume note for coder (team Guess, written 2026-12-20T12:34Z, when the session was compacted)');
    expect(lines.slice(1).map(line => line.split(':')[0])).toEqual(['- Intent', '- Progress', '- State', '- Next step', '- Key files', '- Gotchas']);
  });

  test('intent is the active goals (a done goal is left out); progress is the member\'s latest completed tasks; state is what is open', () => {
    const a = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'build the thing' }).id;
    finish(a, 'coder', 'built it, PR 12');
    h.service.store.create('guess', { from: 'orchestrator', to: 'other', message: 'review the thing' });
    const note = resumeNote(input());
    expect(note).toContain('- Intent: G1 Keep the pilot team cheap and safe');
    expect(note).not.toContain('Ship the sidebar');
    expect(note).toContain(`- Progress: ${a} completed orchestrator→coder: built it, PR 12`);
    expect(note).toMatch(/- State: T-\d+ submitted orchestrator→other: review the thing/);
  });

  test('with nothing recorded it says so plainly, and does not invent', () => {
    const note = resumeNote(input('coder', { team: { ...h.team(), project: undefined } }));
    expect(note).toContain('- Intent: Guess');
    expect(note).toContain('- Progress: no completed task of yours is recorded');
    expect(note).toContain('- State: no task is open');
    expect(note).toContain('- Next step: nothing recorded for you: wait for the next task, schedule or event');
  });

  test('next step is the follow-ups for this member (or for no one in particular), not those for another member', () => {
    const note = resumeNote(input('coder', { records: { decisions: [], mergeOrder: [], followUps: [{ id: 'F1', text: 'rebase on main', for: 'coder' }, { id: 'F2', text: 'ask the user about X' }, { id: 'F3', text: 'not yours', for: 'other' }] } }));
    expect(note).toContain('- Next step: F1 rebase on main; F2 ask the user about X');
    expect(note).not.toContain('not yours');
  });

  test('key files: the member\'s worktree and branch, and the team folder; gotchas: the caveat first, then what waits on the user, a note and a PR', () => {
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.worktree = { path: '/wt/coder', branch: 'coder/x', repo: '/repo' };
    const note = resumeNote(input('coder', { team, records: { decisions: [{ id: 'D1', text: 'merge without a yes?', needsUser: true }, { id: 'D2', text: 'a settled choice' }], followUps: [], mergeOrder: [], member: { pr: 'https://example.test/pr/9', note: 'the build needs node 22' } } }));
    expect(note).toContain('- Key files: worktree /wt/coder (branch coder/x); team folder /teams/guess: HISTORY.md (what happened), STATE.md (current state), reports/');
    const gotchas = note.split('\n').find(line => line.startsWith('- Gotchas'))!;
    expect(gotchas.indexOf('this note is as of its time')).toBeLessThan(gotchas.indexOf('waiting on the user: D1'));
    expect(gotchas).toContain('the build needs node 22');
    expect(gotchas).toContain('your PR: https://example.test/pr/9');
    expect(gotchas).not.toContain('a settled choice');
  });

  test('the orchestrator\'s note counts the tasks it sent and received, and a paused team is said to be paused', () => {
    h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'one' });
    const team = h.team();
    team.alwaysOn = { dailyBudget: 5, since: 'x', pausedAt: '2026-12-20T00:00:00Z' };
    const note = resumeNote(input('orchestrator', { team }));
    expect(note).toMatch(/- State: T-\d+ submitted orchestrator→coder: one/);
    expect(note).toContain('the team is paused');
  });

  test('never more than the cap, however much is recorded, and each field keeps its first item and the heading stays', () => {
    for (let i = 0; i < 12; i++) { const id = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: `work ${i} ${'x'.repeat(300)}` }).id; if (i < 6) finish(id, 'coder', `done ${i} ${'y'.repeat(300)}`); }
    const followUps = Array.from({ length: 8 }, (_, i) => ({ id: `F${i}`, text: 'z'.repeat(400), for: 'coder' }));
    const note = resumeNote(input('coder', { records: { decisions: Array.from({ length: 5 }, (_, i) => ({ id: `D${i}`, text: 'q'.repeat(300), needsUser: true as const })), followUps, mergeOrder: [], member: { note: 'n'.repeat(500) } } }));
    expect(Buffer.byteLength(note)).toBeLessThanOrEqual(RESUME_NOTE_MAX_BYTES);
    const lines = note.split('\n');
    expect(lines).toHaveLength(7);
    for (const line of lines.slice(1)) expect(line.length).toBeGreaterThan('- Intent: '.length);
  });

  test('the same records give the same note', () => {
    h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'one' });
    expect(resumeNote(input())).toBe(resumeNote(input()));
  });

  test('it names no tool to call and no member to start: the note is a record, not an instruction to add work', () => {
    const note = resumeNote(input('orchestrator', { records: { decisions: [], mergeOrder: [], followUps: [{ id: 'F1', text: 'rebase on main' }] } }));
    for (const word of ['launch_member', 'spawn', 'start a', 'orchestrator of']) expect(note.toLowerCase()).not.toContain(word);
  });
});
