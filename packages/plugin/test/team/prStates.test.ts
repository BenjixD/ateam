import { describe, expect, test } from 'vitest';
import type { Exec } from '../../server/autostart/exec';
import { PrStates } from '../../server/team/prStates';

// Whether a PR is open comes from `gh`, once per repo, and is kept: no read runs it, and what cannot be told is not shown (T-910).
const A = 'https://github.com/o/r/pull/1';
const B = 'https://github.com/o/r/pull/2';
const C = 'https://github.com/o/r/pull/3';
const OTHER = 'https://github.com/x/y/pull/9';

const reply = (states: Record<string, string | null>) => JSON.stringify({ data: { repository: Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v ? { state: v } : null])) } });

const setUp = (answer: (query: string) => { code?: number; stdout?: string; timedOut?: boolean }) => {
  let clock = 1_000_000;
  const calls: string[] = [];
  const exec: Exec = async (_file, args) => {
    calls.push(args[3]!);
    const out = answer(args[3]!);
    return { code: out.code ?? 0, stdout: out.stdout ?? '', stderr: '', timedOut: out.timedOut ?? false };
  };
  const states = new PrStates({ exec, gh: 'gh', now: () => clock });
  return { states, calls, tick: (ms: number) => { clock += ms; } };
};

describe('PrStates', () => {
  test('one call per repository asks for all its PRs; merged, closed and open are told apart; nothing is known before it asks', async () => {
    const { states, calls } = setUp(query => (query.includes('"o"') ? { stdout: reply({ p1: 'MERGED', p2: 'OPEN', p3: 'CLOSED' }) } : { stdout: reply({ p9: 'OPEN' }) }));
    expect(states.known(A)).toBeUndefined();
    expect(states.isOpen(A)).toBe(false);
    await states.refresh([A, B, C, OTHER]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('p1: pullRequest(number: 1)');
    expect([states.known(A), states.known(B), states.known(C), states.known(OTHER)]).toEqual(['merged', 'open', 'closed', 'open']);
    expect([states.isOpen(A), states.isOpen(B), states.isOpen(C)]).toEqual([false, true, false]);
  });

  test('reading runs nothing; merged is asked once and never again; open is asked again after two minutes', async () => {
    const { states, calls, tick } = setUp(() => ({ stdout: reply({ p1: 'MERGED', p2: 'OPEN' }) }));
    await states.refresh([A, B]);
    for (let i = 0; i < 5; i++) { states.known(A); states.isOpen(B); }
    await states.refresh([A, B]);
    expect(calls).toHaveLength(1);
    tick(2 * 60_000 + 1);
    await states.refresh([A, B]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('p2:');
    expect(calls[1]).not.toContain('p1:');
  });

  test('a closed PR is asked again after five minutes, so one that was reopened shows; a merged one never is', async () => {
    let state = 'CLOSED';
    const { states, calls, tick } = setUp(() => ({ stdout: reply({ p1: 'MERGED', p3: state }) }));
    await states.refresh([A, C]);
    expect(states.isOpen(C)).toBe(false);
    tick(4 * 60_000);
    await states.refresh([A, C]);
    expect(calls).toHaveLength(1);
    state = 'OPEN';
    tick(60_000 + 1);
    await states.refresh([A, C]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('p3:');
    expect(calls[1]).not.toContain('p1:');
    expect(states.isOpen(C)).toBe(true);
  });

  test('a PR that merged since the last answer is hidden at the next asking', async () => {
    let merged = false;
    const { states, tick } = setUp(() => ({ stdout: reply({ p2: merged ? 'MERGED' : 'OPEN' }) }));
    await states.refresh([B]);
    expect(states.isOpen(B)).toBe(true);
    merged = true;
    tick(3 * 60_000);
    await states.refresh([B]);
    expect(states.isOpen(B)).toBe(false);
  });

  test('an open answer that is too old to trust is not shown when nothing could ask again', async () => {
    const { states, tick } = setUp(() => ({ stdout: reply({ p2: 'OPEN' }) }));
    await states.refresh([B]);
    tick(11 * 60_000);
    expect(states.isOpen(B)).toBe(false);
  });

  test('fail safe: gh failing, timing out, answering nonsense, or not knowing the PR leaves it unknown, hidden, and asked again only after a minute', async () => {
    for (const answer of [{ code: 1, stdout: '' }, { timedOut: true }, { stdout: 'not json' }, { stdout: reply({ p1: null }) }, { stdout: '{}' }]) {
      const { states, calls, tick } = setUp(() => answer);
      await states.refresh([A]);
      expect(states.known(A)).toBeUndefined();
      expect(states.isOpen(A)).toBe(false);
      await states.refresh([A]);
      expect(calls).toHaveLength(1);
      tick(61_000);
      await states.refresh([A]);
      expect(calls).toHaveLength(2);
    }
  });

  test('a repository gh cannot resolve is asked again after six hours, not every minute, and told once (G19: the o/r of a review text logged every minute)', async () => {
    const logs: string[] = [];
    let clock = 1_000_000;
    let calls = 0;
    const exec: Exec = async () => { calls++; return { code: 1, stdout: '', stderr: "gh: Could not resolve to a Repository with the name 'o/r'.", timedOut: false }; };
    const states = new PrStates({ exec, gh: 'gh', now: () => clock, log: m => logs.push(m) });
    await states.refresh([A]);
    clock += 61_000;
    await states.refresh([A]);
    expect(calls).toBe(1);
    clock += 6 * 3_600_000;
    await states.refresh([A]);
    expect(calls).toBe(2);
    expect(logs).toHaveLength(1);
    expect(states.known(A)).toBeUndefined();
  });

  test('a PR url that is not a github.com pull request is unknown without a call; a slow gh does not hold refresh past its limit', async () => {
    const { states, calls } = setUp(() => ({}));
    await states.refresh(['https://ghe.example.com/o/r/pull/1', 'not a url', 'https://github.com/o/r/pull/1; rm -rf']);
    expect(calls).toHaveLength(0);
    const slow = new PrStates({ exec: () => new Promise(() => {}), gh: 'gh' });
    const started = Date.now();
    await slow.refresh([A], 30);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(slow.isOpen(A)).toBe(false);
  });

  test('the same PR asked for twice at once is one call', async () => {
    const { states, calls } = setUp(() => ({ stdout: reply({ p1: 'OPEN' }) }));
    await Promise.all([states.refresh([A]), states.refresh([A])]);
    expect(calls).toHaveLength(1);
  });
});
