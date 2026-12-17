import { describe, expect, it } from 'vitest';
import { memberState, parsePrUrl, parseSnapshot } from '../src/snapshot';
import { NOW, rawSnapshot, snapshot } from './fixtures';

describe('parseSnapshot', () => {
  it('reads members, tracked PRs, needs and spend', () => {
    const s = snapshot();
    expect(s.members.map(m => [m.label, m.state, m.task?.id, m.paneId])).toEqual([['coder-1', 'running', 'T-1', 'P1'], ['coder-2', 'idle', 'T-2', 'P2'], ['reviewer', 'idle', undefined, undefined]]);
    expect(s.members[0].since).toBe(NOW - 4 * 60_000);
    expect(s.trackedPRs.map(p => [p.repo, p.number, p.member])).toEqual([['o/r', 46, 'coder-2'], ['o/r', 47, 'coder-1']]);
    expect(s.trackedPRs[0].reviews).toEqual({ approved: 2, required: 2 });
    expect(s.needsYou).toEqual([{ kind: 'permission', text: 'coder-1 asks to run rm', member: 'coder-1', pr: undefined }]);
    expect(s.spend).toEqual({ total: 82.4, cap: 100 });
  });

  it('defaults what is missing instead of failing', () => {
    const read = parseSnapshot(JSON.stringify({ schema: 1 }));
    expect(read.ok && read.snapshot.members).toEqual([]);
    expect(read.ok && read.snapshot.spend).toBeUndefined();
  });

  it('says unsupported for another schema and invalid for broken JSON', () => {
    expect(parseSnapshot(JSON.stringify(rawSnapshot({ schema: 2 })))).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(parseSnapshot('{nope')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseSnapshot('[]')).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('drops entries without the fields it cannot do without', () => {
    const s = snapshot({ members: [{ state: 'idle' }, { label: 'ok', state: 'idle' }], trackedPRs: [{ member: 'x' }, { url: 'not a pr url' }] });
    expect(s.members.map(m => m.label)).toEqual(['ok']);
    expect(s.trackedPRs).toEqual([]);
  });

  it('treats a closed task as not open', () => {
    const s = snapshot({ members: [{ label: 'a', state: 'idle', task: { id: 'T-9', state: 'completed' } }] });
    expect(s.members[0].task?.open).toBe(false);
  });
});

describe('names', () => {
  it('maps the states a writer may use', () => {
    expect(['working', 'input-required', 'retired', 'failed', 'weird'].map(memberState)).toEqual(['running', 'blocked', 'closed', 'error', 'unknown']);
  });
  it('splits a PR url', () => {
    expect(parsePrUrl('https://github.com/a/b/pull/7')).toEqual({ repo: 'a/b', number: 7 });
    expect(parsePrUrl('https://example.com/a/b/pull/7')).toBeUndefined();
  });
});
