import type { ChecksState, MergeableState, PrStatus, ReviewState, TrackedPr } from './types';

const SAFE_REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export function splitRepo(repo: string): { owner: string; name: string } {
  const m = SAFE_REPO.exec(repo);
  if (!m) throw new Error(`not an owner/name repo: ${repo}`);
  return { owner: m[1], name: m[2] };
}

const FIELDS = `number title state isDraft mergeable reviewDecision
latestReviews(first: 20) { nodes { state } }
commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
  __typename
  ... on CheckRun { status conclusion }
  ... on StatusContext { state }
} } } } } }`;

/** One GraphQL query for a repo: exactly the tracked PR numbers, nothing is searched or listed. */
export function repoQuery(repo: string, numbers: number[]): string {
  const { owner, name } = splitRepo(repo);
  for (const n of numbers) if (!Number.isInteger(n) || n <= 0) throw new Error(`not a PR number: ${n}`);
  const aliases = numbers.map(n => `p${n}: pullRequest(number: ${n}) { ${FIELDS} }`).join('\n');
  return `query { repository(owner: "${owner}", name: "${name}") {\n${aliases}\n} }`;
}

/** The gh arguments for it. `host` is the URL's host; github.com is gh's default. */
export function repoQueryArgs(repo: string, numbers: number[], host?: string): string[] {
  const args = ['api', 'graphql'];
  if (host && host !== 'github.com') args.push('--hostname', host);
  return [...args, '-f', `query=${repoQuery(repo, numbers)}`];
}

interface Node { state?: string; status?: string; conclusion?: string; __typename?: string }

function summarizeChecks(nodes: Node[]): PrStatus['checks'] {
  let passed = 0, failed = 0, pending = 0;
  for (const n of nodes) {
    if (n.__typename === 'StatusContext') {
      if (n.state === 'SUCCESS') passed++;
      else if (n.state === 'PENDING' || n.state === 'EXPECTED') pending++;
      else failed++;
    } else if (n.status !== 'COMPLETED') pending++;
    else if (n.conclusion === 'SUCCESS' || n.conclusion === 'NEUTRAL' || n.conclusion === 'SKIPPED') passed++;
    else failed++;
  }
  const total = nodes.length;
  const state: ChecksState = total === 0 ? 'none' : failed > 0 ? 'failing' : pending > 0 ? 'pending' : 'passing';
  return { state, passed, failed, pending, total };
}

function reviewState(decision: string | null | undefined, latest: string[]): ReviewState {
  if (decision === 'CHANGES_REQUESTED') return 'changes';
  if (decision === 'APPROVED') return 'approved';
  if (decision === 'REVIEW_REQUIRED') return 'required';
  if (latest.includes('CHANGES_REQUESTED')) return 'changes';
  return latest.includes('APPROVED') ? 'approved' : 'none';
}

const MERGEABLE: Record<string, MergeableState> = { MERGEABLE: 'mergeable', CONFLICTING: 'conflicting' };

export function unknownStatus(pr: TrackedPr): PrStatus {
  return {
    url: pr.url, repo: pr.repo, number: pr.number, member: pr.member, title: '', state: 'unknown', draft: false,
    checks: { state: 'none', passed: 0, failed: 0, pending: 0, total: 0 }, review: 'none', mergeable: 'unknown', ready: false,
  };
}

/** The statuses of `tracked` (one repo) from gh's answer. A PR the answer lacks, or null, is `unknown`; extra PRs in it are ignored. */
export function parseRepoAnswer(stdout: string, tracked: TrackedPr[]): PrStatus[] {
  const parsed = JSON.parse(stdout) as { data?: { repository?: Record<string, any> | null }; errors?: { message?: string }[] };
  const repository = parsed.data?.repository;
  if (!repository) throw new Error(parsed.errors?.[0]?.message ?? 'GitHub returned no repository');
  return tracked.map(pr => {
    const n = repository[`p${pr.number}`];
    if (!n) return unknownStatus(pr);
    const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup;
    const checks = summarizeChecks(rollup?.contexts?.nodes ?? []);
    const review = reviewState(n.reviewDecision, (n.latestReviews?.nodes ?? []).map((r: Node) => r.state ?? ''));
    const mergeable = MERGEABLE[n.mergeable] ?? 'unknown';
    const state = n.state === 'OPEN' ? 'open' : n.state === 'MERGED' ? 'merged' : n.state === 'CLOSED' ? 'closed' : 'unknown';
    const draft = n.isDraft === true;
    return {
      url: pr.url, repo: pr.repo, number: pr.number, member: pr.member, title: String(n.title ?? ''), state, draft, checks, review, mergeable,
      ready: state === 'open' && !draft && checks.state === 'passing' && review === 'approved' && mergeable === 'mergeable',
    };
  });
}
