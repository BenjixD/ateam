// Names a member's worktree and branch, and finds what a new one starts from: `feat/<label>` on a worktree called `<label>`,
// or `feat/<team>-<label>` on `<team>-<label>` when those are taken. Ported from iterm-mcp's worktrees/prepare.ts;
// Paseo makes the worktree itself (`createMemberWorktree`), so this only decides, and checks, what to ask it for.
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { PaseoApi } from '@getpaseo/client';
import type { JsonValue } from '@getpaseo/protocol/agent-types';
import { expandHome, slugify } from '../shared';
import type { WorktreeInfo } from '../model';
import { type Git, listWorktrees, realPath, runGit } from './git';

interface WorktreePlan {
  repo: string;
  /** The commit a new branch starts from: the HEAD of the directory. */
  base: string;
  /** The directory's name inside the worktree root, and the Paseo worktree slug. */
  slug: string;
  branch: string;
  /** The branch exists already: the member's own, coming back, or one the orchestrator asked it to continue. */
  existing: boolean;
}

interface PlanInput {
  /** The team's directory: the repository the worktree is made from. */
  directory: string;
  label: string;
  /** The team's name: a second worktree and branch name is made from it. */
  teamName: string;
  /** A retired member coming back: its branch is checked out again, never a new one. */
  branch?: string;
  /**
   * An existing branch the member continues (one with an open pull request, say): checked out instead of a new branch. A
   * branch only on `origin` is fetched and made a local branch that tracks it.
   */
  continueBranch?: string;
}

const firstGitLine = (text: string | undefined): string => (text ?? '').split('\n')[0].trim();

/**
 * Decides the worktree for `label`. A new worktree starts from the HEAD of `directory`. A branch is never silently
 * reused: if `feat/<label>` (or its path) exists, `feat/<team>-<label>` is tried, and if that is taken too the launch
 * fails. Only a member coming back (`branch`) or one told to continue a branch (`continueBranch`) checks out an existing
 * branch. Throws, with the reason, when `directory`
 * is not in a git repository (or in a bare one), or when every name is taken.
 */
export async function planWorktree(input: PlanInput, git: Git = runGit): Promise<WorktreePlan> {
  const label = slugify(input.label);
  if (!label) throw new Error('A worktree needs a label: it names the directory and the branch.');
  const directory = resolve(expandHome(input.directory));
  if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error(`The directory ${directory} does not exist or is not a directory.`);

  const top = await git(directory, ['rev-parse', '--show-toplevel']);
  const common = await git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!top.ok || !common.ok) throw new Error(`${directory} is not in a git repository, so ${label} cannot have a worktree: ${firstGitLine(top.error ?? common.error)}`);
  if (basename(common.stdout.trim()) !== '.git') throw new Error(`${directory} is in a bare repository, which can't host worktrees here.`);
  const repo = dirname(common.stdout.trim());
  const head = await git(directory, ['rev-parse', 'HEAD']);
  if (!head.ok) throw new Error(`${directory} has no commit to start a worktree from: ${firstGitLine(head.error)}`);
  const base = head.stdout.trim();

  const listed = await listWorktrees(git, repo);
  if ('error' in listed) throw new Error(`Could not list the worktrees of ${repo}: ${listed.error}`);
  const inUse = (slug: string) => listed.worktrees.some(item => !item.main && basename(item.path) === slug);
  const branchExists = async (branch: string): Promise<boolean> => (await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;

  const team = slugify(input.teamName);
  const names = [{ slug: label, branch: `feat/${label}` }, ...(team ? [{ slug: `${team}-${label}`, branch: `feat/${team}-${label}` }] : [])];
  const reasons: string[] = [];
  if (input.continueBranch) {
    const branch = await continuable(git, repo, input.continueBranch, label);
    const used = listed.worktrees.find(item => item.branch === branch);
    if (used) throw new Error(`Branch ${branch} is already checked out in ${used.path}, and a branch can be checked out in only one place. Switch that checkout to another branch first, or leave ${label} on a new branch.`);
    const slug = names.find(name => !inUse(name.slug))?.slug;
    if (!slug) throw new Error(`No worktree name free for ${label}: ${names.map(name => name.slug).join(', ')} are in use.`);
    return { repo, base, slug, branch, existing: true };
  }
  if (input.branch) {
    if (!(await branchExists(input.branch))) throw new Error(`Branch ${input.branch} of ${label} is gone, so its worktree cannot come back.`);
    const used = listed.worktrees.find(item => item.branch === input.branch);
    if (used) throw new Error(`Branch ${input.branch} is already checked out in ${used.path}.`);
    const slug = names.find(name => !inUse(name.slug))?.slug;
    if (!slug) throw new Error(`No worktree name free for ${label}: ${names.map(name => name.slug).join(', ')} are in use.`);
    return { repo, base, slug, branch: input.branch, existing: true };
  }
  for (const name of names) {
    if (inUse(name.slug)) { reasons.push(`worktree ${name.slug} is in use`); continue; }
    if (await branchExists(name.branch)) { reasons.push(`branch ${name.branch} exists`); continue; }
    return { repo, base, ...name, existing: false };
  }
  throw new Error(`No worktree for ${label}: ${reasons.join('; ')}.${team ? '' : ' (Without a team name there is no second name to try.)'} Use another label, or remove what is in the way.`);
}

/**
 * The local branch for `continueBranch`: the branch itself when it is local, else one made from `origin/<branch>` (fetched
 * first) that tracks it. Refuses a name that is not a branch name, and the default branch of `origin`: a member works on its
 * own branch, never on the one everyone merges into.
 */
async function continuable(git: Git, repo: string, wanted: string, label: string): Promise<string> {
  const branch = wanted.trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
  if (!branch || !(await git(repo, ['check-ref-format', '--branch', branch])).ok) throw new Error(`"${wanted}" is not a branch name.`);
  const originHead = await git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const defaults = originHead.ok ? [originHead.stdout.trim().replace(/^origin\//, '')] : ['main', 'master'];
  if (defaults.includes(branch)) throw new Error(`${branch} is the repository's default branch: ${label} works on its own branch, not on ${branch}. Give the branch of the work to continue (a pull request's head branch), or leave ${label} on a new branch.`);
  const has = async (ref: string) => (await git(repo, ['show-ref', '--verify', '--quiet', ref])).ok;
  if (await has(`refs/heads/${branch}`)) return branch;
  await git(repo, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  if (!(await has(`refs/remotes/origin/${branch}`))) throw new Error(`Branch ${branch} is neither in ${repo} nor on its origin, so ${label} cannot continue it. Check the name (a pull request's head branch), or leave ${label} on a new branch.`);
  const made = await git(repo, ['branch', '--track', branch, `origin/${branch}`]);
  if (!made.ok) throw new Error(`Could not make a local branch ${branch} from origin/${branch}: ${firstGitLine(made.error)}`);
  return branch;
}

/**
 * The directory a charter member's worktree is made from: its own `repo`, else the charter's, else the team's directory (a repository
 * only for a team started in one; an adopted team's folder is not).
 */
export function worktreeSource(member: { repo?: string }, charter: { repo?: string } | undefined, teamDirectory: string): string {
  const repo = member.repo ?? charter?.repo;
  return repo ? resolve(expandHome(repo)) : teamDirectory;
}

/** Why `planWorktree` failed, and, when the directory it used was the team's own, what to set. */
export function explainWorktreeError(error: unknown, source: string, teamDirectory: string, label: string): Error {
  const message = (error as Error).message;
  if (source !== teamDirectory) return error as Error;
  return new Error(`${message} Name the repository ${label}'s worktree is made from: \`repo: <path>\` on the member or the team in the template (the charter is approved with it; for a team already approved, the user runs \`agent-teams team repo <team> <path>\`), or launch ${label} with worktree: false.`);
}

/**
 * What would stop a worktree member of the charter from launching, one line each: run it before the charter is recorded, so a
 * wrong repository is found while the user is still being asked, not at the launch after their yes. Empty: all can launch.
 */
export async function worktreeProblems(charter: { repo?: string; members: Array<{ label: string; repo?: string; worktree: boolean; host?: string }> }, input: { teamDirectory: string; teamName: string }, git: Git = runGit): Promise<string[]> {
  const problems: string[] = [];
  for (const member of charter.members.filter(m => m.worktree && !m.host)) {
    const source = worktreeSource(member, charter, input.teamDirectory);
    try {
      await planWorktree({ directory: source, label: member.label, teamName: input.teamName }, git);
    } catch (error) {
      problems.push(`${member.label}: ${explainWorktreeError(error, source, input.teamDirectory, member.label).message}`);
    }
  }
  return problems;
}

/**
 * The member's worktree as a Paseo workspace: a new branch off the base, or an existing branch checked out. The workspace
 * carries `metadata.team` (the team id, plus the label and branch), so an agent created in it joins the team like any agent in
 * the team's workspace, and `onCreateAfter` finds its worktree there.
 */
export async function createMemberWorktree(paseo: PaseoApi, plan: WorktreePlan, input: { teamId: string; teamName: string; label: string; directory: string }): Promise<WorktreeInfo> {
  const metadata: Record<string, JsonValue> = { team: { id: input.teamId, worktree: { label: input.label, branch: plan.branch, repo: plan.repo } } };
  const workspace = await paseo.workspaces.create({
    source: plan.existing
      ? { kind: 'worktree', cwd: plan.repo, action: 'checkout', refName: plan.branch, worktreeSlug: plan.slug }
      : { kind: 'worktree', cwd: plan.repo, action: 'branch-off', refName: plan.base, branchName: plan.branch, worktreeSlug: plan.slug },
    title: `${input.teamName}: ${input.label}`,
    metadata,
  } as Parameters<PaseoApi['workspaces']['create']>[0]);
  await workspace.refresh();
  const path = workspace.directory;
  if (!path) throw new Error(`Paseo made the worktree workspace ${workspace.id} but reported no directory for it.`);
  return { path: realPath(path), branch: plan.branch, repo: plan.repo, workspaceId: workspace.id };
}

/** The worktree a workspace's metadata says it is, if it is a member's. */
export function readWorkspaceWorktree(metadata: Readonly<Record<string, JsonValue>> | null | undefined): { label: string; branch: string; repo: string } | undefined {
  const team = metadata?.team;
  const worktree = team && typeof team === 'object' && !Array.isArray(team) ? (team as Record<string, JsonValue>).worktree : undefined;
  if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) return undefined;
  const { label, branch, repo } = worktree as Record<string, JsonValue>;
  return typeof label === 'string' && typeof branch === 'string' && typeof repo === 'string' ? { label, branch, repo } : undefined;
}
