import type { TrackedPr } from '../../src/prs/types';

export const tracked = (number: number, member = 'coder-1', repo = 'o/r'): TrackedPr =>
  ({ url: `https://github.com/${repo}/pull/${number}`, repo, number, member, source: 'artifact' });

export interface FakePr {
  state?: string; isDraft?: boolean; mergeable?: string; reviewDecision?: string | null;
  reviews?: string[]; checks?: object[]; title?: string;
}

export const ok = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };
export const bad = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' };
export const running = { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null };

export function node(n: number, p: FakePr = {}) {
  return {
    number: n, title: p.title ?? `PR ${n}`, state: p.state ?? 'OPEN', isDraft: p.isDraft ?? false, mergeable: p.mergeable ?? 'MERGEABLE',
    reviewDecision: p.reviewDecision ?? null,
    latestReviews: { nodes: (p.reviews ?? []).map(state => ({ state })) },
    commits: { nodes: [{ commit: { statusCheckRollup: p.checks ? { contexts: { nodes: p.checks } } : null } }] },
  };
}

/** gh's answer for one repo: the PRs in `prs` by number. */
export const answer = (prs: Record<number, FakePr | null>) =>
  JSON.stringify({ data: { repository: Object.fromEntries(Object.entries(prs).map(([n, p]) => [`p${n}`, p === null ? null : node(Number(n), p)])) } });

/** The PR numbers a `gh api graphql` call asks for. */
export const askedNumbers = (args: string[]): number[] =>
  [...(args.find(a => a.startsWith('query='))?.matchAll(/p(\d+): pullRequest/g) ?? [])].map(m => Number(m[1]));
