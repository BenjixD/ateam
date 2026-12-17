import { describe, expect, it } from 'vitest';
import { parsePr, pollPrs, repoQuery, type GhRunner } from '../src/github';
import { snapshot } from './fixtures';

const node = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  reviewDecision: null,
  title: `PR ${number}`,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  ...over,
});

function fakeGh(repos: Record<string, Record<string, unknown>>) {
  const calls: string[][] = [];
  const run: GhRunner = async args => {
    calls.push(args);
    const owner = args[args.indexOf('-f') + 1].replace('owner=', '');
    const name = args[args.indexOf('-f', args.indexOf('-f') + 1) + 1].replace('name=', '');
    const repository = repos[`${owner}/${name}`];
    if (!repository) throw new Error('Could not resolve to a Repository');
    return JSON.stringify({ data: { repository } });
  };
  return { run, calls };
}

describe('the GitHub query', () => {
  it('asks for the tracked numbers and nothing else', () => {
    const query = repoQuery([46, 47]);
    expect(query).toContain('pullRequest(number: 46)');
    expect(query).toContain('pullRequest(number: 47)');
    expect(query).not.toContain('pullRequests');
    expect(query).not.toMatch(/pullRequest\(number: (?!46|47)/);
  });
});

describe('pollPrs', () => {
  const tracked = snapshot().trackedPRs;

  it('makes one call per repo and returns the tracked PRs', async () => {
    const { run, calls } = fakeGh({ 'o/r': { pr46: node(46, { state: 'MERGED' }), pr47: node(47, { reviewDecision: 'APPROVED' }) } });
    const result = await pollPrs(tracked, run);
    expect(calls).toHaveLength(1);
    expect(result.errors).toEqual([]);
    expect(result.prs['https://github.com/o/r/pull/46']).toMatchObject({ state: 'merged' });
    expect(result.prs['https://github.com/o/r/pull/47']).toMatchObject({ state: 'open', checks: 'pass', review: 'approved', mergeable: 'yes' });
  });

  it('never returns an untracked open PR, even when the answer holds one', async () => {
    const { run, calls } = fakeGh({ 'o/r': { pr46: node(46), pr47: node(47), pr99: node(99, { title: 'someone else' }) } });
    const result = await pollPrs(tracked, run);
    expect(Object.keys(result.prs).sort()).toEqual(['https://github.com/o/r/pull/46', 'https://github.com/o/r/pull/47']);
    expect(calls.flat().join(' ')).not.toContain('99');
  });

  it('calls once per repo for PRs in two repos and keeps the other repo when one fails', async () => {
    const two = [...tracked, { url: 'https://github.com/x/y/pull/5', repo: 'x/y', number: 5 }];
    const { run, calls } = fakeGh({ 'o/r': { pr46: node(46), pr47: node(47) } });
    const result = await pollPrs(two, run);
    expect(calls).toHaveLength(2);
    expect(Object.keys(result.prs)).toHaveLength(2);
    expect(result.errors).toEqual(['x/y: Could not resolve to a Repository']);
  });

  it('passes owner and name as strings (-f), so a numeric repo name or a leading @ is not converted', async () => {
    const { run, calls } = fakeGh({ 'o/r': { pr46: node(46), pr47: node(47) } });
    await pollPrs(tracked, run);
    expect(calls[0]).not.toContain('-F');
    expect(calls[0].filter(arg => arg === '-f')).toHaveLength(3);
  });

  it('reports a repo GitHub cannot resolve instead of showing its PRs as not polled for ever', async () => {
    const run: GhRunner = async () => JSON.stringify({ data: { repository: null }, errors: [{ message: 'Could not resolve to a Repository with the name o/r.' }] });
    const result = await pollPrs(tracked, run);
    expect(result.prs).toEqual({});
    expect(result.errors).toEqual(['o/r: Could not resolve to a Repository with the name o/r.']);
    const bare: GhRunner = async () => JSON.stringify({ data: { repository: null } });
    expect((await pollPrs(tracked, bare)).errors).toEqual(['o/r: GitHub returned no repository']);
  });

  it('makes no call for nothing tracked', async () => {
    const { run, calls } = fakeGh({});
    expect((await pollPrs([], run)).prs).toEqual({});
    expect(calls).toHaveLength(0);
  });
});

describe('parsePr', () => {
  it('maps checks, reviews and conflicts', () => {
    expect(parsePr(node(1, { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] }, reviewDecision: 'CHANGES_REQUESTED', mergeable: 'CONFLICTING', isDraft: true }))).toMatchObject({ checks: 'fail', review: 'changes', mergeable: 'conflict', draft: true });
    expect(parsePr(node(1, { commits: { nodes: [] } }))?.checks).toBe('none');
    expect(parsePr(node(1, { state: 'CLOSED' }))?.state).toBe('closed');
    expect(parsePr(null)).toBeUndefined();
  });
});
