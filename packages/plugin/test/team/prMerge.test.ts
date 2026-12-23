import { describe, expect, test } from 'vitest';
import { prMerge, refusedForStack, type GhRun } from '../../server/team/prMerge';
import { isGhMerge, isGhWrite } from '../../server/team/shellCommands';

const stub = (...replies: Array<{ status: number; stdout?: string; stderr?: string }>) => {
  const calls: string[][] = [];
  const gh: GhRun = args => {
    calls.push(args);
    const r = replies[calls.length - 1] ?? { status: 1, stderr: 'unexpected call' };
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { gh, calls };
};

describe('ateam pr-merge (C3, with a stubbed gh)', () => {
  test('a plain merge is one gh pr merge call', () => {
    const { gh, calls } = stub({ status: 0, stdout: 'merged' });
    expect(prMerge('o/r', '12', {}, gh)).toEqual({ code: 0, out: 'merged', err: '' });
    expect(calls).toEqual([['pr', 'merge', '12', '-R', 'o/r', '--squash']]);
  });

  test('gh refusing because the PR is in a stack falls back to PUT merge-async, with the same method', () => {
    const { gh, calls } = stub({ status: 1, stderr: 'GraphQL: Pull request is in a stack; use PUT /pulls/{n}/merge-async' }, { status: 0, stdout: '{"merged":true}' });
    const done = prMerge('o/r', '12', { method: 'merge' }, gh);
    expect(done.code).toBe(0);
    expect(done.out).toContain('merge-async');
    expect(calls[1]).toEqual(['api', '-X', 'PUT', 'repos/o/r/pulls/12/merge-async', '-f', 'merge_method=merge']);
  });

  test('any other refusal is returned as it is, with no second call', () => {
    const { gh, calls } = stub({ status: 1, stderr: 'Pull request is not mergeable: required checks have not passed' });
    expect(prMerge('o/r', '12', {}, gh)).toMatchObject({ code: 1, err: expect.stringContaining('not mergeable') });
    expect(calls).toHaveLength(1);
  });

  test('a failed merge-async reports both errors', () => {
    const { gh } = stub({ status: 1, stderr: 'in a stack\n' }, { status: 1, stderr: 'merge-async: 403' });
    expect(prMerge('o/r', '12', {}, gh)).toMatchObject({ code: 1, err: expect.stringContaining('403') });
  });

  test('a repo or number that is not one is refused without calling gh', () => {
    const { gh, calls } = stub();
    expect(prMerge('o/r; rm -rf', '12', {}, gh).code).toBe(2);
    expect(prMerge('o/r', '12x', {}, gh).code).toBe(2);
    expect(calls).toEqual([]);
    expect(refusedForStack('plain failure')).toBe(false);
  });
});

describe('what counts as a merge for the policy', () => {
  test.each([
    'gh pr merge 7 --squash',
    'ateam pr-merge o/r 7',
    'agent-teams pr-merge o/r 7 --squash',
    'gh api -X PUT repos/o/r/pulls/7/merge-async -f merge_method=squash',
    'gh api --method PUT repos/o/r/pulls/7/merge',
    "bash -c 'gh api -X PUT repos/o/r/pulls/7/merge-async'",
  ])('%s', command => expect(isGhMerge(command)).toBe(true));

  test.each(['gh api repos/o/r/pulls/7/merge', 'gh api -X GET repos/o/r/pulls/7', 'gh pr view 7', 'echo pr-merge'])('%s is not', command => expect(isGhMerge(command)).toBe(false));

  test('the helper and the endpoint are writes too', () => {
    expect(isGhWrite('gh api -X PUT repos/o/r/pulls/7/merge-async')).toBe(true);
  });
});
