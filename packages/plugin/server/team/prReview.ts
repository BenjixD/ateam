// pr_review: the reviewer of an always-on PR-review team posts its verdict on a pull request, in one of the repositories the team's PR gate watches:
// an approval, a request for changes or a comment, a few lines at most. A team's own reviewers do not use it: their verdicts stay in the team's reports.
// The tool cannot name any other repository, merge, close or edit, and it cannot post a whole review: the text is capped.
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { defineAgentTool, type AgentToolContext } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { charterMemberOf, type Team } from '../model';
import { resolveRoleKind } from '../model/roleKind';
import { gateRepos } from '../gate/prGate';
import { failed, type Identity } from './identity';
import { PR_REVIEW_TOOL } from './prompt';

export { PR_REVIEW_TOOL };
/** What a posted review may say: its verdict and a couple of lines (the blocking reasons), not the review itself. */
export const MAX_BODY = 400;
export const MAX_BODY_LINES = 3;
/** Why a text is too long for a posted review (more than 3 lines or 400 characters once trimmed), or undefined. Lines are counted as any reader sees them, blank ones too. */
export function bodyProblem(text: string): string | undefined {
  const body = text.trim();
  if (body.length > MAX_BODY) return `A posted review is at most ${MAX_BODY} characters: give the verdict and the blocking reasons only; the whole review stays in your report.`;
  if (body.split(/\r\n|[\n\r\u0085\u2028\u2029]/).length > MAX_BODY_LINES) return `A posted review is at most ${MAX_BODY_LINES} lines: give the verdict and the blocking reasons only; the whole review stays in your report.`;
  return undefined;
}

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GH_TIMEOUT_MS = 30_000;
const EVENT_FLAG = { approve: '--approve', request_changes: '--request-changes', comment: '--comment' } as const;

/** Runs `gh <args>`: no shell, a time limit. Replaceable in tests. */
export type RunGh = (args: string[]) => Promise<{ ok: boolean; text: string }>;

export const runGh: RunGh = args =>
  new Promise(done => {
    execFile('gh', args, { cwd: tmpdir(), timeout: GH_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' } }, (error, stdout, stderr) => {
      const text = (error ? stderr || stdout || error.message : stdout || stderr).trim();
      done({ ok: !error, text });
    });
  });

export interface PrReviewOptions {
  run?: RunGh;
  /** A team's folder, where its `gate.json` says which repositories it watches. */
  folder: (teamId: string) => string;
}

export const prReviewDescription = [
  `Reviewer of an always-on PR-review team only. Posts your verdict on a pull request on GitHub: \`event\` approve, request_changes or comment, and \`body\`: at most ${MAX_BODY_LINES} lines and ${MAX_BODY} characters, the blocking reasons only. The review itself stays in your report.`,
  '`repo` (owner/name) is one the team\'s PR gate watches; leave it out when the gate watches one. It posts only a review (no merge, no close, no edit). Only post when the orchestrator\'s task says to.',
].join(' ');

export function prReviewTool(identity: Identity, options: PrReviewOptions) {
  const run = options.run ?? runGh;
  return defineAgentTool({
    name: PR_REVIEW_TOOL,
    title: 'Post a PR review',
    description: prReviewDescription,
    input: z.object({
      pr: z.number().int().positive().describe('The pull request number'),
      repo: z.string().optional().describe('owner/name, one of the repositories the team\'s PR gate watches; optional when it watches one'),
      event: z.enum(['approve', 'request_changes', 'comment']),
      body: z.string().refine(text => !bodyProblem(text), { message: `At most ${MAX_BODY_LINES} lines and ${MAX_BODY} characters` }).describe(`The verdict's reason: at most ${MAX_BODY_LINES} lines and ${MAX_BODY} characters; required for request_changes and comment`),
    }),
    execute: async (input, context) => {
      const caller = await reviewerCaller(identity, context, options.folder);
      if (failed(caller)) return caller;
      const repo = input.repo?.trim() || (caller.repos.length === 1 ? caller.repos[0] : undefined);
      if (!repo) return { isError: true, text: `Name the repository (repo: owner/name): the PR gate of this team watches ${caller.repos.join(', ') || 'none'}.` };
      if (!REPO_NAME.test(repo) || !caller.repos.some(watched => watched.toLowerCase() === repo.toLowerCase())) {
        return { isError: true, text: `${repo} is not a repository this team's PR gate watches (${caller.repos.join(', ') || 'none'}).` };
      }
      const body = input.body.trim();
      if (!body && input.event !== 'approve') return { isError: true, text: `A ${input.event.replace('_', ' ')} review needs body text.` };
      const tooLong = bodyProblem(body);
      if (tooLong) return { isError: true, text: tooLong };
      const result = await run(['pr', 'review', String(input.pr), '-R', `github.com/${repo}`, EVENT_FLAG[input.event], ...(body ? ['--body', body] : [])]);
      if (!result.ok) return { isError: true, text: `GitHub did not take the review: ${result.text.slice(0, 500)}` };
      return { text: `Posted: ${input.event.replace('_', ' ')} on ${repo}#${input.pr}.${result.text ? ` ${result.text.slice(0, 300)}` : ''}` };
    },
  });
}

/** The repositories whose pull requests this member may post a verdict on: those of the PR gate of an always-on team, for its charter reviewer; none for anyone else. */
export function reviewReposOf(team: Team, label: string, folder: (teamId: string) => string): string[] {
  const planned = charterMemberOf(team.charter, label);
  if (!planned || resolveRoleKind(planned.kind, planned.label, planned.role) !== 'reviewer' || !team.alwaysOn) return [];
  return gateRepos(folder(team.id));
}

/** The caller of pr_review: a charter reviewer of an always-on team whose PR gate watches at least one repository. */
async function reviewerCaller(identity: Identity, context: Pick<AgentToolContext, 'agent' | 'paseo'>, folder: (teamId: string) => string) {
  const principal = await identity.resolve(context.paseo, context.agent, { verifySession: true });
  if (principal?.kind !== 'member') return { isError: true as const, text: `${PR_REVIEW_TOOL} is for the reviewer of an always-on PR-review team.` };
  const charterMember = charterMemberOf(principal.team.charter, principal.label);
  if (!charterMember || resolveRoleKind(charterMember.kind, charterMember.label, charterMember.role) !== 'reviewer') {
    return { isError: true as const, text: `Only a reviewer can call ${PR_REVIEW_TOOL}.` };
  }
  const repos = reviewReposOf(principal.team, principal.label, folder);
  if (!repos.length) return { isError: true as const, text: `${PR_REVIEW_TOOL} is for an always-on PR-review team with a PR gate; this team's verdicts stay in its reports.` };
  return { team: principal.team, repos };
}
