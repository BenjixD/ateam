import { describe, expect, test, vi } from 'vitest';
import { PrStore } from '../../src/prs/store';
import type { RunGh, TrackedPr } from '../../src/prs/types';
import { answer, askedNumbers, ok, tracked } from './helpers';

/** A repo's open PRs on GitHub, tracked or not: the fake answers for the numbers it is asked about, and logs the calls. */
function setup(initial: TrackedPr[], github: Record<string, Record<number, object | null>> = { 'o/r': { 1: { checks: [ok], reviewDecision: 'APPROVED' }, 2: { checks: [ok] }, 77: { checks: [ok] } } }) {
  let list = initial;
  let t = 1_000_000;
  const calls: string[][] = [];
  const runGh: RunGh = vi.fn(async args => {
    calls.push(args);
    const repo = /owner: "([^"]+)", name: "([^"]+)"/.exec(args.join(' '));
    const prs = github[`${repo![1]}/${repo![2]}`] ?? {};
    return answer(Object.fromEntries(askedNumbers(args).map(n => [n, prs[n] ?? null])));
  });
  const ticks: (() => void)[] = [];
  const store = new PrStore({ tracked: () => list, runGh, pollMs: 30 * 60_000, now: () => t, every: fn => { ticks.push(fn); return () => { ticks.length = 0; }; } });
  return { store, calls, ticks, setTracked: (l: TrackedPr[]) => { list = l; }, advance: (ms: number) => { t += ms; }, runGh };
}

const settle = () => new Promise(r => setTimeout(r, 0));

describe('PrStore', () => {
  test('only the tracked PRs are asked about and shown: an untracked open PR of the same repo never appears', async () => {
    const { store, calls } = setup([tracked(1), tracked(2)]);
    await store.refresh();
    expect(calls).toHaveLength(1);
    expect(askedNumbers(calls[0])).toEqual([1, 2]);
    expect(store.getState().prs.map(p => p.number)).toEqual([1, 2]);
    expect(store.getState().prs.find(p => p.number === 77)).toBeUndefined();
  });

  test('a PR that GitHub returns although it is not tracked is dropped', async () => {
    const { store } = setup([tracked(1)]);
    const extra = vi.fn(async () => answer({ 1: { checks: [ok] }, 77: { checks: [ok] } }));
    const s = new PrStore({ tracked: () => [tracked(1)], runGh: extra, pollMs: 1 });
    await s.refresh();
    expect(s.getState().prs.map(p => p.number)).toEqual([1]);
    await store.refresh();
  });

  test('one gh call per repo, in parallel', async () => {
    const { store, calls } = setup([tracked(1), tracked(2), tracked(3, 'coder-2', 'o/other')], { 'o/r': { 1: {}, 2: {} }, 'o/other': { 3: {} } });
    await store.refresh();
    expect(calls).toHaveLength(2);
    expect(calls.map(askedNumbers).sort()).toEqual([[1, 2], [3]]);
  });

  test('start fetches at once, then on every tick of the poll, and stop ends it', async () => {
    const { store, calls, ticks } = setup([tracked(1)]);
    store.start();
    await settle();
    expect(calls).toHaveLength(1);
    expect(ticks).toHaveLength(1);
    ticks[0]();
    await settle();
    expect(calls).toHaveLength(2);
    store.stop();
    expect(ticks).toHaveLength(0);
  });

  test('the default poll is the pollMs it is given, passed to the timer', () => {
    const every = vi.fn(() => () => {});
    new PrStore({ tracked: () => [], runGh: async () => '', pollMs: 42, every }).start();
    expect(every).toHaveBeenCalledWith(expect.any(Function), 42);
  });

  test('refresh calls that overlap share one gh run', async () => {
    const { store, calls } = setup([tracked(1)]);
    await Promise.all([store.refresh(), store.refresh()]);
    expect(calls).toHaveLength(1);
    await store.refresh();
    expect(calls).toHaveLength(2);
  });

  test('a failing repo keeps its older statuses, reports the error, and recovers', async () => {
    const { store, runGh } = setup([tracked(1)]);
    await store.refresh();
    const before = store.getState().prs[0];
    (runGh as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('gh: HTTP 502\nmore'));
    await store.refresh();
    expect(store.getState().errors).toEqual({ 'o/r': 'gh: HTTP 502' });
    expect(store.getState().prs[0]).toEqual(before);
    await store.refresh();
    expect(store.getState().errors).toEqual({});
  });

  test('a PR that is not fetched yet is unknown, and a PR that leaves the tracked list leaves the state', async () => {
    const { store, setTracked } = setup([tracked(1)]);
    expect(store.getState().prs[0].state).toBe('unknown');
    await store.refresh();
    setTracked([tracked(2)]);
    store.trackedChanged();
    expect(store.getState().prs.map(p => [p.number, p.state])).toEqual([[2, 'unknown']]);
  });

  test('a newly tracked PR fetches its repo, but not more than once a minute', async () => {
    const { store, calls, setTracked, advance } = setup([tracked(1)]);
    await store.refresh();
    advance(61_000);
    setTracked([tracked(1), tracked(2)]);
    store.trackedChanged();
    await settle();
    expect(calls).toHaveLength(2);
    expect(store.getState().prs.map(p => p.state)).toEqual(['open', 'open']);
    setTracked([tracked(1), tracked(2), tracked(5)]);
    store.trackedChanged();
    await settle();
    expect(calls).toHaveLength(2);
    advance(61_000);
    store.trackedChanged();
    await settle();
    expect(calls).toHaveLength(3);
  });

  test('a snapshot change that adds no PR asks GitHub nothing', async () => {
    const { store, calls } = setup([tracked(1)]);
    await store.refresh();
    store.trackedChanged();
    await settle();
    expect(calls).toHaveLength(1);
  });

  test('subscribers hear of changes; the state read is stable between them', async () => {
    const { store } = setup([tracked(1)]);
    const seen = vi.fn();
    store.subscribe(seen);
    const first = store.getState();
    expect(store.getState()).toBe(first);
    await store.refresh();
    expect(seen).toHaveBeenCalled();
    expect(store.getState()).not.toBe(first);
    expect(store.getState().fetchedAt['o/r']).toBe(1_000_000);
  });

  test('the member of a PR follows the tracked list', async () => {
    const { store, setTracked } = setup([tracked(1, 'coder-1')]);
    await store.refresh();
    setTracked([tracked(1, 'coder-2')]);
    store.trackedChanged();
    expect(store.getState().prs[0].member).toBe('coder-2');
  });
});
