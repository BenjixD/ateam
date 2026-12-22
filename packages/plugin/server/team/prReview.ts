// pr_verdict and pr_review: the reviewers of an always-on PR-review team record the blocking issues they found in a pull request, and what is posted on GitHub is
// only the blocking issues every reviewer raised, a couple of lines at most, as one request for changes (never an approval, a comment or a whole review; nothing when the
// reviewers do not agree). They work on the repositories the team's PR gate watches. A team's own reviewers do not use them: their verdicts stay in the team's reports.
// The tools cannot name any other repository, merge, close or edit, and `pr_review` posts only the text the recorded verdicts agree on.
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { defineAgentTool, type AgentToolContext } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { charterMemberOf, type Team } from '../model';
import { resolveRoleKind } from '../model/roleKind';
import { gateRepos } from '../gate/prGate';
import { failed, type Identity } from './identity';
import { PR_REVIEW_TOOL, PR_VERDICT_TOOL } from './prompt';
import { agreedBody, bodyProblem, judge, keyOf, MAX_BODY, MAX_BODY_LINES, MAX_ISSUE_TEXT, MAX_ISSUES, readVerdicts, record, revisionOf, writeVerdicts, type Issue } from './prVerdicts';

export { PR_REVIEW_TOOL, PR_VERDICT_TOOL, bodyProblem, MAX_BODY, MAX_BODY_LINES };

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/i;
const ONE_LINE = /^[^\r\n\u0085\u2028\u2029]+$/;
const GH_TIMEOUT_MS = 30_000;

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
  /** A team's folder, where its `gate.json` says which repositories it watches and where the reviewers' verdicts are kept. */
  folder: (teamId: string) => string;
  now?: () => Date;
}

export const prVerdictDescription = [
  'Reviewer of an always-on PR-review team only. Records the BLOCKING issues you found in a pull request, for the joint verdict (nothing is posted by this call, and it needs no yes from the user).',
  'Only post-worthy, major issues: a bug, a break, a way past a rule. `sha` is the full head commit you reviewed; `repo` (owner/name) is one the team\'s PR gate watches.',
  '`issues`: each with your own `code` and a one-line `text`. The first reviewer to record is the anchor: the other reviewers are shown its issues in the answer and name, in `confirms`, the codes they also found on their own review (record again with `confirms` after reading them; confirm only what you found or have now checked in the code; a confirmation carries the revision (the `revision` field) of the anchor\'s issues you checked, and counts only while that is the current one).',
  'Only the anchor\'s issues that every reviewer confirmed can be posted; if there are none, or reviewers disagree, nothing is posted, not even an approval. Record when the orchestrator\'s task says the user wants a verdict posted. The whole review stays in your report.',
].join(' ');

export const prReviewDescription = [
  'Reviewer of an always-on PR-review team only. Posts the joint verdict on GitHub: one request for changes with the blocking issues every reviewer raised, once all reviewers have recorded with pr_verdict.',
  `\`body\` must be exactly the text pr_verdict gave you (at most ${MAX_BODY_LINES} lines and ${MAX_BODY} characters): the call is refused for any other text, for a head that is no longer the PR's current one, and when nothing is agreed or a reviewer of the team has not recorded.`,
  'It posts only that review, on the commit the reviewers reviewed (no approval, no comment, no merge, no close, no edit). The user is asked first and sees the exact text.',
].join(' ');

const bad = (text: string) => ({ isError: true as const, text });

/** A caller's repository and head, checked: the repo is one the gate watches (as written there), the sha is a full commit id. */
function target(caller: { repos: string[] }, input: { repo: string; sha: string }) {
  const repo = input.repo.trim();
  const watched = caller.repos.find(name => name.toLowerCase() === repo.toLowerCase());
  if (!REPO_NAME.test(repo) || !watched) return bad(`${repo} is not a repository this team's PR gate watches (${caller.repos.join(', ') || 'none'}).`);
  if (!SHA.test(input.sha.trim())) return bad('sha is the full 40-character head commit you reviewed (gh pr view <n> --json headRefOid).');
  return { repo: watched, sha: input.sha.trim().toLowerCase() };
}

/** The reviewers of the team's charter, started or not: a post waits for every one of them (one that is not running, or was never launched, has not agreed). */
const reviewersOf = (team: Team): string[] =>
  (team.charter?.members ?? []).filter(planned => resolveRoleKind(planned.kind, planned.label, planned.role) === 'reviewer').map(planned => planned.label);

const listed = (issues: readonly Issue[]) => issues.map(issue => `${issue.code}: ${issue.text}`).join('\n');

export function prVerdictTool(identity: Identity, options: PrReviewOptions) {
  const now = options.now ?? (() => new Date());
  return defineAgentTool({
    name: PR_VERDICT_TOOL,
    title: 'Record the blocking issues of a PR review',
    description: prVerdictDescription,
    input: z.object({
      pr: z.number().int().positive().describe('The pull request number'),
      repo: z.string().max(100).describe('owner/name, one of the repositories the team\'s PR gate watches'),
      sha: z.string().max(64).describe('The full head commit you reviewed'),
      issues: z.array(z.object({
        code: z.string().trim().min(1).max(40).regex(/^\S+$/).describe('Your code for the issue (platform#123-S2)'),
        text: z.string().trim().min(1).max(MAX_ISSUE_TEXT).regex(ONE_LINE).describe(`One line, at most ${MAX_ISSUE_TEXT} characters`),
      })).max(MAX_ISSUES).describe('Your blocking issues, none if there are none'),
      confirms: z.array(z.string().max(40)).max(MAX_ISSUES).optional().describe('Codes of the anchor\'s issues you also found on your own'),
      revision: z.string().max(16).optional().describe('The revision of the anchor\'s issues you checked, as the last answer gave it: required with confirms'),
    }),
    execute: async (input, context) => {
      const caller = await reviewerCaller(identity, context, options.folder);
      if (failed(caller)) return caller;
      const where = target(caller, input);
      if ('isError' in where) return where;
      const codes = input.issues.map(issue => issue.code);
      if (new Set(codes).size !== codes.length) return bad('Two of your issues have the same code: give each its own.');
      const folder = options.folder(caller.team.id);
      const all = readVerdicts(folder);
      const key = keyOf(where.repo, input.pr, where.sha);
      const before = Object.hasOwn(all, key) ? all[key] : undefined;
      if (before?.posted !== undefined) return bad(`${where.repo}#${input.pr} at ${where.sha.slice(0, 8)} has its joint review posted already; a new head commit starts a new one.`);
      const confirms = [...new Set(input.confirms ?? [])];
      const seenBefore = Boolean(before && Object.hasOwn(before.verdicts, caller.label));
      const { entry, withdrawn } = record(all, key, where.sha, caller.label, input.issues, [], now().toISOString());
      const anchor = judge(entry, reviewersOf(caller.team)).anchor!;
      if (caller.label === anchor && confirms.length) return bad('You recorded first, so yours are the issues the others confirm: you have nothing to confirm.');
      const candidates = entry.verdicts[anchor].issues;
      const unknown = confirms.filter(code => !candidates.some(issue => issue.code === code));
      if (unknown.length) return bad(`${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not an issue ${anchor} recorded (${candidates.map(issue => issue.code).join(', ') || 'none'}).`);
      const revision = revisionOf(candidates);
      if (caller.label !== anchor && confirms.length && input.revision?.trim() !== revision) {
        return bad(`Nothing is confirmed: ${input.revision ? `revision ${input.revision.trim().slice(0, 16)} is not the current one` : 'no revision given'}. ${anchor}'s blocking issues now (revision ${revision}); call again with confirms for the ones you also found and revision ${revision}:\n${listed(candidates)}`);
      }
      entry.verdicts[caller.label].confirms = confirms;
      const joint = judge(entry, reviewersOf(caller.team));
      const firstShow = caller.label !== anchor && !confirms.length && candidates.length > 0 && !seenBefore;
      writeVerdicts(folder, all);

      const head = `${withdrawn.length ? `You changed issues the others had confirmed: ${withdrawn.join(', ')} must be confirmed again. ` : ''}Recorded for ${where.repo}#${input.pr} at ${where.sha.slice(0, 8)}: your ${input.issues.length} blocking issue${input.issues.length === 1 ? '' : 's'}${caller.label === anchor ? ' (you are the anchor)' : `, and ${confirms.length} of ${anchor}'s confirmed`}.`;
      if (firstShow) {
        return { text: `${head} ${anchor}'s blocking issues, to check against your own review of the code (revision ${revisionOf(candidates)}; call again with confirms for the ones you also found and that revision; confirms empty if none; this call is recorded as it is until then):\n${listed(candidates)}` };
      }
      if (joint.pending.length) return { text: `${head} Waiting for ${joint.pending.join(', ')} to record. Nothing is posted unless every reviewer raised the same blocking issue.${caller.label !== anchor && candidates.length ? ` ${anchor}'s issues (revision ${revisionOf(candidates)}):\n${listed(candidates)}` : ''}` };
      if (!joint.agreed.length) return { text: `${head} Every reviewer has recorded and no blocking issue is raised by all of them: nothing will be posted, not even an approval.` };
      return { text: `${head} Every reviewer has recorded. Raised by all of them:\n${listed(joint.agreed)}\nTo post them call ${PR_REVIEW_TOOL} (repo ${where.repo}, pr ${input.pr}, sha ${where.sha}) with this body, exactly:\n${agreedBody(joint.agreed)}` };
    },
  });
}

export function prReviewTool(identity: Identity, options: PrReviewOptions) {
  const run = options.run ?? runGh;
  return defineAgentTool({
    name: PR_REVIEW_TOOL,
    title: 'Post the joint PR review',
    description: prReviewDescription,
    input: z.object({
      pr: z.number().int().positive().describe('The pull request number'),
      repo: z.string().max(100).describe('owner/name, one of the repositories the team\'s PR gate watches'),
      sha: z.string().max(64).describe('The full head commit the reviewers recorded for'),
      body: z.string().refine(text => !bodyProblem(text), { message: `At most ${MAX_BODY_LINES} lines and ${MAX_BODY} characters` }).describe('Exactly the text pr_verdict gave you'),
    }),
    execute: async (input, context) => {
      const caller = await reviewerCaller(identity, context, options.folder);
      if (failed(caller)) return caller;
      const where = target(caller, input);
      if ('isError' in where) return where;
      const body = input.body.trim();
      const tooLong = bodyProblem(body);
      if (tooLong) return bad(tooLong);
      const folder = options.folder(caller.team.id);
      const all = readVerdicts(folder);
      const key = keyOf(where.repo, input.pr, where.sha);
      const entry = Object.hasOwn(all, key) ? all[key] : undefined;
      if (!entry) return bad(`No reviewer has recorded for ${where.repo}#${input.pr} at ${where.sha.slice(0, 8)}: record with ${PR_VERDICT_TOOL} first.`);
      if (entry.posted !== undefined) return bad(`${where.repo}#${input.pr} at ${where.sha.slice(0, 8)} has its joint review posted already.`);
      const joint = judge(entry, reviewersOf(caller.team));
      if (joint.pending.length || !joint.complete) return bad(`Not every reviewer has recorded (waiting for ${joint.pending.join(', ') || 'the first'}): nothing is posted until they have.`);
      if (!joint.agreed.length) return bad('No blocking issue is raised by every reviewer: nothing is posted, not even an approval.');
      const expected = agreedBody(joint.agreed);
      if (body !== expected) return bad(`The text is not what the reviewers agree on. It is exactly:\n${expected}`);
      const head = await run(['pr', 'view', String(input.pr), '-R', `github.com/${where.repo}`, '--json', 'headRefOid', '--jq', '.headRefOid']);
      if (!head.ok) return bad(`The head of ${where.repo}#${input.pr} could not be read, so nothing is posted: ${head.text.slice(0, 300)}`);
      if (head.text.trim().toLowerCase() !== where.sha) return bad(`${where.repo}#${input.pr} is at ${head.text.trim().slice(0, 40) || 'an unknown commit'} now, not ${where.sha.slice(0, 8)}: the reviewers' verdicts are for an older head. Nothing is posted; review the new head.`);
      // Claimed with no await between the read and the write: two reviewers calling at once post once.
      const claim = readVerdicts(folder);
      if (!Object.hasOwn(claim, key) || claim[key].posted !== undefined) return bad(`${where.repo}#${input.pr} at ${where.sha.slice(0, 8)} has its joint review posted already.`);
      // What was agreed when it was read may have changed during the head lookup: the claim is made on the record as it is now.
      const now = judge(claim[key], reviewersOf(caller.team));
      if (now.pending.length || !now.complete || agreedBody(now.agreed) !== body || !now.agreed.length) return bad(`The reviewers' verdicts changed while the head was being read: nothing is posted. ${now.agreed.length ? `They now agree on exactly:\n${agreedBody(now.agreed)}` : 'No blocking issue is raised by every reviewer now.'}`);
      claim[key].posted = body;
      writeVerdicts(folder, claim);
      const result = await run(['api', '--hostname', 'github.com', '-X', 'POST', `repos/${where.repo}/pulls/${input.pr}/reviews`, '-f', 'event=REQUEST_CHANGES', '-f', `commit_id=${where.sha}`, '-f', `body=${body}`, '--jq', '.html_url']);
      if (!result.ok) {
        const current = readVerdicts(folder);
        if (Object.hasOwn(current, key)) { delete current[key].posted; writeVerdicts(folder, current); }
        return bad(`GitHub did not take the review: ${result.text.slice(0, 500)}`);
      }
      return { text: `Posted: request changes on ${where.repo}#${input.pr} with ${joint.agreed.length} agreed blocking issue${joint.agreed.length === 1 ? '' : 's'}.${result.text ? ` ${result.text.slice(0, 300)}` : ''}` };
    },
  });
}

/** The repositories whose pull requests this member may post a verdict on: those of the PR gate of an always-on team, for its charter reviewer; none for anyone else. */
export function reviewReposOf(team: Team, label: string, folder: (teamId: string) => string): string[] {
  const planned = charterMemberOf(team.charter, label);
  if (!planned || resolveRoleKind(planned.kind, planned.label, planned.role) !== 'reviewer' || !team.alwaysOn) return [];
  return gateRepos(folder(team.id));
}

/** The caller of pr_verdict and pr_review: a charter reviewer of an always-on team whose PR gate watches at least one repository. */
async function reviewerCaller(identity: Identity, context: Pick<AgentToolContext, 'agent' | 'paseo'>, folder: (teamId: string) => string) {
  const principal = await identity.resolve(context.paseo, context.agent, { verifySession: true });
  if (principal?.kind !== 'member') return { isError: true as const, text: `${PR_REVIEW_TOOL} and ${PR_VERDICT_TOOL} are for the reviewer of an always-on PR-review team.` };
  const charterMember = charterMemberOf(principal.team.charter, principal.label);
  if (!charterMember || resolveRoleKind(charterMember.kind, charterMember.label, charterMember.role) !== 'reviewer') {
    return { isError: true as const, text: `Only a reviewer can call ${PR_REVIEW_TOOL} or ${PR_VERDICT_TOOL}.` };
  }
  const repos = reviewReposOf(principal.team, principal.label, folder);
  if (!repos.length) return { isError: true as const, text: `${PR_REVIEW_TOOL} and ${PR_VERDICT_TOOL} are for an always-on PR-review team with a PR gate; this team's verdicts stay in its reports.` };
  return { team: principal.team, label: principal.label, repos };
}
