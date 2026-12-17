// One `gh api graphql` call per repo, asking for exactly the tracked PRs by number: an untracked PR is never requested, so it
// can never reach the sidebar. Runs from a timer or the refresh command, never from a render.
import { execFile } from 'node:child_process';
import type { GhPr } from './derive';
import type { TrackedPR } from './snapshot';

/** Runs `gh` with these arguments and returns its stdout. */
export type GhRunner = (args: string[]) => Promise<string>;

export const runGh: GhRunner = args =>
  new Promise((resolve, reject) => {
    execFile('gh', args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim().split('\n')[0]));
      else resolve(stdout);
    });
  });

const FIELDS = 'number url state isDraft mergeable reviewDecision title commits(last:1){nodes{commit{statusCheckRollup{state}}}}';

export function repoQuery(numbers: number[]): string {
  const aliases = numbers.map(number => `pr${number}: pullRequest(number: ${number}) { ${FIELDS} }`).join(' ');
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${aliases} } }`;
}

const CHECKS: Record<string, GhPr['checks']> = { SUCCESS: 'pass', FAILURE: 'fail', ERROR: 'fail', PENDING: 'pending', EXPECTED: 'pending' };
const REVIEWS: Record<string, GhPr['review']> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'required' };
const MERGEABLE: Record<string, GhPr['mergeable']> = { MERGEABLE: 'yes', CONFLICTING: 'conflict' };

/** One `pullRequest` node of the response. */
export function parsePr(node: any): GhPr | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const state = node.state === 'MERGED' ? 'merged' : node.state === 'CLOSED' ? 'closed' : node.state === 'OPEN' ? 'open' : undefined;
  if (!state) return undefined;
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  return {
    state,
    draft: node.isDraft === true,
    title: typeof node.title === 'string' ? node.title : '',
    checks: CHECKS[rollup] ?? 'none',
    review: REVIEWS[node.reviewDecision] ?? 'none',
    mergeable: MERGEABLE[node.mergeable] ?? 'unknown',
  };
}

export interface PollResult {
  /** By PR url, for the tracked PRs only. */
  prs: Record<string, GhPr>;
  /** One message per repo whose call failed; their PRs keep what they had. */
  errors: string[];
}

export async function pollPrs(tracked: readonly TrackedPR[], run: GhRunner = runGh): Promise<PollResult> {
  const byRepo = new Map<string, TrackedPR[]>();
  for (const pr of tracked) byRepo.set(pr.repo, [...(byRepo.get(pr.repo) ?? []), pr]);
  const result: PollResult = { prs: {}, errors: [] };
  await Promise.all(
    [...byRepo].map(async ([repo, prs]) => {
      const [owner, name] = repo.split('/');
      try {
        const out = await run(['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${repoQuery(prs.map(pr => pr.number))}`]);
        const answer = JSON.parse(out);
        const repository = answer?.data?.repository;
        if (!repository) throw new Error(answer?.errors?.[0]?.message ?? 'GitHub returned no repository');
        for (const pr of prs) {
          const parsed = parsePr(repository[`pr${pr.number}`]);
          if (parsed) result.prs[pr.url] = parsed;
        }
      } catch (error) {
        result.errors.push(`${repo}: ${(error as Error).message}`);
      }
    }),
  );
  return result;
}
