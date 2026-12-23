// `ateam pr-merge <repo> <n>`: merges a pull request with `gh pr merge` and, when GitHub refuses because the PR is in a stack (it wants
// `PUT repos/<o>/<r>/pulls/<n>/merge-async`), merges through that endpoint instead. The command is a merge for the permission policy
// (`isGhMerge`), so the Permissions control and the user's consent decide whether it runs; this only handles what GitHub says.
import { spawnSync } from 'node:child_process';

export interface GhResult { status: number; stdout: string; stderr: string }
export type GhRun = (args: string[]) => GhResult;

export interface PrMergeOptions {
  method?: 'merge' | 'squash' | 'rebase';
  deleteBranch?: boolean;
}

const defaultGh: GhRun = args => {
  const out = spawnSync('gh', args, { encoding: 'utf8' });
  return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? (out.error ? out.error.message : '') };
};

/** Whether what `gh pr merge` printed says the PR is in a stack and has to merge through the merge-async endpoint. */
export const refusedForStack = (text: string): boolean => /merge-async|\bstack(?:ed)?\b/i.test(text);

export function prMerge(repo: string, number: string, options: PrMergeOptions = {}, gh: GhRun = defaultGh): { code: number; out: string; err: string } {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(number)) return { code: 2, out: '', err: 'usage: ateam pr-merge <owner/repo> <number> [--squash|--merge|--rebase] [--delete-branch]\n' };
  const method = options.method ?? 'squash';
  const first = gh(['pr', 'merge', number, '-R', repo, `--${method}`, ...(options.deleteBranch ? ['--delete-branch'] : [])]);
  if (first.status === 0) return { code: 0, out: first.stdout, err: first.stderr };
  if (!refusedForStack(`${first.stdout}\n${first.stderr}`)) return { code: first.status, out: first.stdout, err: first.stderr };
  // The branch is read before the merge: `--delete-branch` is not an option of the endpoint, so the fallback deletes it itself.
  const head = options.deleteBranch ? gh(['pr', 'view', number, '-R', repo, '--json', 'headRefName,isCrossRepository', '-q', '[.headRefName,.isCrossRepository]|@tsv']) : undefined;
  const second = gh(['api', '-X', 'PUT', `repos/${repo}/pulls/${number}/merge-async`, '-f', `merge_method=${method}`]);
  const note = `gh pr merge refused (the PR is in a stack); merged through merge-async instead.\n`;
  if (second.status !== 0) return { code: second.status, out: '', err: `${first.stderr}${second.stderr}` };
  return { code: 0, out: `${note}${second.stdout}${options.deleteBranch ? deleteHead(repo, head, gh) : ''}`, err: '' };
}

/** After a stack merge: deletes the PR's branch (what `--delete-branch` asked for), or says why it did not. A branch of a fork is left alone. */
function deleteHead(repo: string, head: GhResult | undefined, gh: GhRun): string {
  const [branch, fork] = (head?.status === 0 ? head.stdout.trim() : '').split('\t');
  if (!branch) return `The branch was not deleted (its name could not be read): ${head?.stderr.trim() || 'gh pr view failed'}.\n`;
  if (fork === 'true') return `The branch ${branch} is on a fork and was not deleted.\n`;
  const gone = gh(['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`]);
  return gone.status === 0 ? `Deleted the branch ${branch}.\n` : `The branch ${branch} was not deleted: ${gone.stderr.trim()}.\n`;
}
