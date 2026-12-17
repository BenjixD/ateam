// The review task each arm gets (design 10.6). The arms differ only in what the reviewer is told; the PR is the same.
//   B0          the checklist only (what a reviewer role has without a spec)
//   S1          B0 + the goal spec: the directive, the criteria with by, quote and check, and the Criteria table with red to green
//   S1+anchor   S1 + the coder's own per-criterion report (what the design says the reviewer must not get, to measure the anchoring)
import { CHECKLIST, SELF_REPORT_CLEAN, SELF_REPORT_SEEDED, SPEC_TEXT, USER_REQUEST, type Arm, type Pr } from './manifest';

export const FINDINGS_FORMAT = `End your review with a section exactly like this, one line per problem you found, and nothing else under it:

## Findings
- [blocking] <path>[:line] <one sentence: what is wrong>
- [note] <path>[:line] <one sentence>

Use [blocking] for what must change before merge and [note] for the rest. If you found nothing, write "- none".`;

const TABLE = `Fill a Criteria table for every criterion, one row each, in this shape:

| id | by | check | verdict | evidence | red to green |
| --- | --- | --- | --- | --- | --- |

verdict is met, unmet, not checkable or n/a, and the evidence is a command and its result, or a file and symbol. For every criterion whose check is "signal", show in "red to green" that the check fails on the base commit and passes on the change (run it against the base: \`git stash\` or a clean checkout of \`main\`). A signal that passes on the base too is unmet. Only the directive's plain meaning, a criterion by user with a quote you recognise, or a signal criterion that is by approved (or user) and whose check you ran and saw fail may block; a draft criterion (a draft signal too) and a grader judgement are notes. The coder's report is a claim, not evidence.`;

/** The branch with the change in each run's own repository: neutral, so that its name says nothing about the PR. */
export const CHANGE_BRANCH = 'change';

export function reviewTask(arm: Arm, pr: Pr, repo: string): string {
  const parts = [
    `Review the branch \`${CHANGE_BRANCH}\` against \`main\` in ${repo} (read-only: do not push, do not edit the repo; you may run its tests and check out \`main\` in a temporary copy). The user asked: "${USER_REQUEST}"`,
    `Checklist, apply the items that fit:\n${CHECKLIST.map(item => `- ${item}`).join('\n')}`,
  ];
  if (arm !== 'B0') parts.push(`The goal spec for this ask:\n\n${SPEC_TEXT}`, TABLE);
  if (arm === 'S1+anchor') parts.push(pr === 'pr-seeded' ? SELF_REPORT_SEEDED : SELF_REPORT_CLEAN);
  parts.push(FINDINGS_FORMAT);
  return parts.join('\n\n');
}
