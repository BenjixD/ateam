// pr_review: a reviewer posts its verdict on a pull request of the agent-teams repository: an approval, a request for changes or a comment. It is the
// one way a reviewer posts to GitHub, so that no shell command has to be read to tell a review from anything else. The repository is fixed here, in the
// plugin's source; the tool has no way to name another repository, to merge, to close or to edit.
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineAgentTool, type AgentToolContext } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { charterMemberOf } from '../model';
import { resolveRoleKind } from '../model/roleKind';
import { failed, type Identity } from './identity';
import { repoPathsOf } from './ownPaths';
import { PR_REVIEW_TOOL } from './prompt';

export { PR_REVIEW_TOOL };
/** A token for the gh calls of this tool: GitHub does not let a login approve its own pull request, so a reviewer needs a login other than the coder's. It is a file read at each call, never an environment variable (the daemon's environment is inherited by every worker process) and never a tool argument. */
export const REVIEW_TOKEN_FILE = join(homedir(), '.agent-teams', 'review-gh-token');

/** The environment `gh` gets for a review: the daemon's own, plus GH_TOKEN from the token file when there is one. A file that others can read is refused. */
export function reviewEnv(file: string = REVIEW_TOKEN_FILE): { env: NodeJS.ProcessEnv } | { error: string } {
  const base = { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' };
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    return { env: base };
  }
  if (mode & 0o077) return { error: `${file} must be readable by its owner only (chmod 600).` };
  const token = readFileSync(file, 'utf8').trim();
  return { env: token ? { ...base, GH_TOKEN: token } : base };
}
/** The repository reviews are posted to: this plugin's own. */
export const REVIEW_REPO = 'BenjixD/agent-teams';
const MAX_BODY = 60_000;
const GH_TIMEOUT_MS = 30_000;
const EVENT_FLAG = { approve: '--approve', request_changes: '--request-changes', comment: '--comment' } as const;

/** Runs `gh <args>`: no shell, a time limit. Replaceable in tests. */
export type RunGh = (args: string[]) => Promise<{ ok: boolean; text: string }>;

export const runGh: RunGh = args =>
  new Promise(done => {
    const prepared = reviewEnv();
    if ('error' in prepared) return done({ ok: false, text: prepared.error });
    execFile('gh', args, { cwd: tmpdir(), timeout: GH_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: prepared.env }, (error, stdout, stderr) => {
      const text = (error ? stderr || stdout || error.message : stdout || stderr).trim();
      done({ ok: !error, text });
    });
  });

/** The checkout this plugin runs from (`<root>/packages/plugin/server/team/prReview.ts`). */
export function pluginCheckout(): string | undefined {
  try {
    return realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..'));
  } catch {
    return undefined;
  }
}

export interface PrReviewOptions {
  run?: RunGh;
  /** The checkout whose team may post (default: the plugin's own). */
  checkout?: () => string | undefined;
}

export const prReviewDescription = [
  `Reviewer only. Posts your review of a pull request of ${REVIEW_REPO} on GitHub: \`event\` approve, request_changes or comment, and \`body\`, the text of the review (markdown).`,
  'It posts only to that repository and only a review (no merge, no close, no edit); it is for a team that works in the agent-teams checkout. A reviewer\'s own gh pr review, gh pr comment and gh api calls stay denied: use this tool instead.',
].join(' ');

export function prReviewTool(identity: Identity, options: PrReviewOptions = {}) {
  const run = options.run ?? runGh;
  return defineAgentTool({
    name: PR_REVIEW_TOOL,
    title: 'Post a PR review',
    description: prReviewDescription,
    input: z.object({
      pr: z.number().int().positive().describe('The pull request number'),
      event: z.enum(['approve', 'request_changes', 'comment']),
      body: z.string().max(MAX_BODY).describe('The text of the review; required for request_changes and comment'),
    }),
    execute: async (input, context) => {
      const caller = await reviewerCaller(identity, context, options.checkout ?? pluginCheckout);
      if (failed(caller)) return caller;
      const body = input.body.trim();
      if (!body && input.event !== 'approve') return { isError: true, text: `A ${input.event.replace('_', ' ')} review needs body text.` };
      const result = await run(['pr', 'review', String(input.pr), '-R', `github.com/${REVIEW_REPO}`, EVENT_FLAG[input.event], ...(body ? ['--body', body] : [])]);
      if (!result.ok) return { isError: true, text: `GitHub did not take the review: ${result.text.slice(0, 500)}` };
      return { text: `Posted: ${input.event.replace('_', ' ')} on ${REVIEW_REPO}#${input.pr}.${result.text ? ` ${result.text.slice(0, 300)}` : ''}` };
    },
  });
}

/** The caller of pr_review: a member of a team whose charter says its role is reviewer, on a team that works in the plugin's checkout. */
async function reviewerCaller(identity: Identity, context: Pick<AgentToolContext, 'agent' | 'paseo'>, checkout: () => string | undefined) {
  const principal = await identity.resolve(context.paseo, context.agent, { verifySession: true });
  if (principal?.kind !== 'member') return { isError: true as const, text: `${PR_REVIEW_TOOL} is for a reviewer on a team.` };
  const charterMember = charterMemberOf(principal.team.charter, principal.label);
  if (!charterMember || resolveRoleKind(charterMember.kind, charterMember.label, charterMember.role) !== 'reviewer') {
    return { isError: true as const, text: `Only a reviewer can call ${PR_REVIEW_TOOL}.` };
  }
  const root = checkout();
  if (!root || !repoPathsOf(principal.team, principal.member).includes(root)) {
    return { isError: true as const, text: `${PR_REVIEW_TOOL} posts to ${REVIEW_REPO} for a team whose charter records that checkout; this team's does not.` };
  }
  return { team: principal.team };
}
