import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSnapshot } from '../src/snapshot';
import { member, NOW, rawSnapshot, snapshot } from './fixtures';

describe('parseSnapshot', () => {
  it('reads members, tracked PRs, needs and spend from a schema 1 file', () => {
    const s = snapshot();
    expect(s.members.map(m => [m.label, m.state, m.task?.id, m.paneId])).toEqual([['coder-1', 'running', 'T-1', 'P1'], ['coder-2', 'idle', 'T-2', 'P2'], ['reviewer', 'idle', undefined, undefined]]);
    expect(s.members[0].since).toBe(NOW - 4 * 60_000);
    expect(s.members[1].task?.open).toBe(true);
    expect(s.trackedPRs.map(p => [p.repo, p.number, p.member])).toEqual([['o/r', 46, 'coder-2'], ['o/r', 47, 'coder-1']]);
    expect(s.needsYou).toEqual([{ kind: 'permission', text: 'coder-1 asks to run rm', member: 'coder-1' }]);
    expect(s.spend).toEqual({ total: 82.4, cap: 100 });
  });

  it('lists what waits on the user as needs, and keeps the team\'s own records apart', () => {
    const decision = { id: 'D1', text: 'pick', at: 'x' };
    const s = snapshot({
      needsYou: { permissions: [{ text: 'rm' }], decisions: [decision], questions: [{ goal: 'G1', id: 'Q1', text: 'which?', proposed: 'a', cost: 'low', status: 'open' }], followUps: [{ id: 'F1', text: 'merge it', for: 'user', at: 'x' }] },
      teamRecords: { decisions: [{ ...decision, id: 'D2' }, { ...decision, id: 'D3' }], followUps: [{ id: 'F2', text: 'x', at: 'x' }] },
    });
    expect(s.needsYou.map(n => [n.kind, n.text])).toEqual([['permission', 'rm'], ['question', 'G1 Q1: which? (proposed: a)'], ['decision', 'D1: pick'], ['follow-up', 'F1: merge it']]);
    expect(s.records.decisions.map(d => d.id)).toEqual(['D2', 'D3']);
    expect(s.records.followUps.map(d => d.id)).toEqual(['F2']);
  });

  it('carries today\'s spend and the daily budget of an always-on team next to the lifetime total', () => {
    const today = { day: '2026-12-20', usd: 3.89, budgetUsd: 20, counts: 'all', lowerBound: true };
    expect(parseSnapshot(JSON.stringify(rawSnapshot({ cost: { members: [], totalUsd: 49.77, today } }))).ok).toBe(true);
    const read = parseSnapshot(JSON.stringify(rawSnapshot({ cost: { members: [], totalUsd: 49.77, today } })));
    expect(read.ok && read.snapshot.spend).toEqual({ total: 49.77, cap: undefined, today: { day: '2026-12-20', usd: 3.89, budget: 20, lowerBound: true } });
    // No lifetime figure was measured: today's cost is not passed off as the lifetime total.
    const unmeasured = parseSnapshot(JSON.stringify(rawSnapshot({ cost: { members: [], today } })));
    expect(unmeasured.ok && unmeasured.snapshot.spend).toEqual({ today: { day: '2026-12-20', usd: 3.89, budget: 20, lowerBound: true } });
  });
  it('keeps only active members, and has no spend when nothing was measured', () => {
    const s = snapshot({ members: [member('on'), member('gone', { state: 'retired' })], cost: { members: [] } });
    expect(s.members.map(m => m.label)).toEqual(['on']);
    expect(s.spend).toBeUndefined();
  });

  it('shows a member whose task waits for the user as blocked', () => {
    const s = snapshot({ members: [member('a', { agent: 'running', task: { id: 'T-9', state: 'input-required' }, openTasks: 1 })] });
    expect(s.members[0].state).toBe('blocked');
  });

  it('says unsupported for another schema and invalid for broken JSON', () => {
    expect(parseSnapshot(JSON.stringify(rawSnapshot({ schema: 2 })))).toMatchObject({ ok: false, reason: 'unsupported', detail: 'schema 2' });
    expect(parseSnapshot('{nope')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseSnapshot('[]')).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('is the Paseo plugin\'s own schema file, byte for byte (drift test)', () => {
    const mine = fs.readFileSync(path.join(__dirname, '../src/snapshotFile.ts'), 'utf8');
    const theirs = fs.readFileSync(path.join(__dirname, '../../plugin/server/team/snapshotFile.ts'), 'utf8');
    expect(mine).toBe(theirs);
  });
});
