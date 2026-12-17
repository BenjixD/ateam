import { describe, expect, test } from 'vitest';
import { parseRepoAnswer, repoQuery, repoQueryArgs } from '../../src/prs/query';
import { answer, bad, ok, running, tracked } from './helpers';

describe('repoQuery', () => {
  test('names exactly the tracked numbers, one alias each', () => {
    const q = repoQuery('o/r', [47, 50]);
    expect([...q.matchAll(/pullRequest\(number: (\d+)\)/g)].map(m => m[1])).toEqual(['47', '50']);
    expect(q).toContain('owner: "o", name: "r"');
  });

  test('rejects a repo or number that could carry something else into the query', () => {
    expect(() => repoQuery('o/r") { x', [1])).toThrow('not an owner/name repo');
    expect(() => repoQuery('o/r', [1.5])).toThrow('not a PR number');
    expect(() => repoQuery('o/r', [-1])).toThrow('not a PR number');
  });

  test('one gh api graphql call; --hostname only for a host other than github.com', () => {
    const args = repoQueryArgs('o/r', [1]);
    expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(args).not.toContain('--hostname');
    expect(repoQueryArgs('o/r', [1], 'github.com')).not.toContain('--hostname');
    expect(repoQueryArgs('o/r', [1], 'ghe.example.com')).toEqual(expect.arrayContaining(['--hostname', 'ghe.example.com']));
  });
});

describe('parseRepoAnswer', () => {
  const one = (pr: Parameters<typeof answer>[0][number]) => parseRepoAnswer(answer({ 5: pr }), [tracked(5)])[0];

  test('green checks, approved, mergeable: ready to merge', () => {
    const s = one({ checks: [ok, ok], reviewDecision: 'APPROVED' });
    expect(s).toMatchObject({ state: 'open', review: 'approved', mergeable: 'mergeable', ready: true });
    expect(s.checks).toEqual({ state: 'passing', passed: 2, failed: 0, pending: 0, total: 2 });
  });

  test('a failing or running check keeps it from ready, and is counted', () => {
    expect(one({ checks: [ok, bad], reviewDecision: 'APPROVED' })).toMatchObject({ ready: false, checks: { state: 'failing', passed: 1, failed: 1 } });
    expect(one({ checks: [ok, running], reviewDecision: 'APPROVED' })).toMatchObject({ ready: false, checks: { state: 'pending', pending: 1 } });
  });

  test('status contexts count: SUCCESS passes, PENDING waits, others fail', () => {
    const ctx = (state: string) => ({ __typename: 'StatusContext', state });
    expect(one({ checks: [ctx('SUCCESS'), ctx('PENDING'), ctx('ERROR')] }).checks).toMatchObject({ passed: 1, pending: 1, failed: 1 });
  });

  test('without a review decision, an approving review counts, and a change request blocks', () => {
    expect(one({ checks: [ok], reviews: ['APPROVED'] })).toMatchObject({ review: 'approved', ready: true });
    expect(one({ checks: [ok], reviews: ['APPROVED', 'CHANGES_REQUESTED'] })).toMatchObject({ review: 'changes', ready: false });
    expect(one({ checks: [ok] })).toMatchObject({ review: 'none', ready: false });
    expect(one({ checks: [ok], reviewDecision: 'REVIEW_REQUIRED' })).toMatchObject({ review: 'required', ready: false });
  });

  test('a conflict, a draft, no checks, or a merged PR is not ready', () => {
    expect(one({ checks: [ok], reviewDecision: 'APPROVED', mergeable: 'CONFLICTING' })).toMatchObject({ mergeable: 'conflicting', ready: false });
    expect(one({ checks: [ok], reviewDecision: 'APPROVED', mergeable: 'UNKNOWN' })).toMatchObject({ mergeable: 'unknown', ready: false });
    expect(one({ checks: [ok], reviewDecision: 'APPROVED', isDraft: true }).ready).toBe(false);
    expect(one({ reviewDecision: 'APPROVED' })).toMatchObject({ checks: { state: 'none' }, ready: false });
    expect(one({ checks: [ok], reviewDecision: 'APPROVED', state: 'MERGED' })).toMatchObject({ state: 'merged', ready: false });
  });

  test('a PR GitHub does not know is unknown; a PR the answer carries but nobody tracks is ignored', () => {
    const out = parseRepoAnswer(answer({ 5: { checks: [ok] }, 6: null, 99: { checks: [ok] } }), [tracked(5), tracked(6)]);
    expect(out.map(s => [s.number, s.state])).toEqual([[5, 'open'], [6, 'unknown']]);
  });

  test('an answer without the repository is an error, with GitHub\'s message', () => {
    expect(() => parseRepoAnswer(JSON.stringify({ data: { repository: null }, errors: [{ message: 'Could not resolve to a Repository' }] }), [tracked(5)]))
      .toThrow('Could not resolve to a Repository');
  });
});
