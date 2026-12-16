// Flow tests for "the session you talk to is the orchestrator" (research/decisions.md, package 3).
// BLOCKED on package 1 (CLI: adopt/attach/migrate/--spawn, paths) and package 2 (identity resolver, gating, notices, confirm boundary).
// They are todos until those PRs land; each names the contract it checks, then becomes a real test on top of the merged code.
import { describe, test } from 'vitest';

describe('clean install (blocked on package 1)', () => {
  test.todo('adopt from a clean Paseo home with no team providers configured: opencode-team is ensured before the import, and nothing is written if that fails');
  test.todo('adopt refuses $HOME, the cwd and a temp folder without --allow-dir, and writes no state');
  test.todo('adopt turn 1 imports nothing and writes a pending record keyed by the session id; turn 2 (idempotent) imports with --cwd = the team folder and writes team.json.orchestrator');
  test.todo('a failed adopt removes only what that attempt made; a retry leaves one team, one agent, one workspace');
});

describe('spoofing (blocked on package 2)', () => {
  test.todo('an agent with metadata label "orchestrator" but another {sessionId, agentId, serverId} gets no orchestrator tools, and each privileged tool (approve_team, launch_member, retire_member, resume_member, end_team) refuses it when called directly');
  test.todo('task_send / task_list / task_cancel treat a forged orchestrator label as an ordinary member');
  test.todo('an import-open with the right labels but no durable identity record gets no privileged tools (no label-based pending adoption)');
  test.todo('permission role and [team approval] routing resolve through team.json.orchestrator, not a roster label');
});

describe('restart and attach (blocked on packages 1 and 2)', () => {
  test.todo('attach finds the agent by team.json.orchestrator, verifies session, cwd and identity, rebinds, and checks the tools; "already imported" alone is not success');
  test.todo('attach on an archived record re-imports the same agentId; on a changed daemon token or base URL it rebinds');
  test.todo('a team.json with no orchestrator falls back to the member labelled orchestrator (migration only)');
});

describe('bridge failure (blocked on package 1)', () => {
  test.todo('a bridge already bound to another daemon is never stolen: adopt stops, names the owner without secrets, and leaves no partial state');
  test.todo('with the Paseo daemon unreachable, attach and end degrade safely and say what to do');
});

describe('notices (blocked on package 2)', () => {
  test.todo('for an adopted orchestrator a [team approval] notice and task events are stored, not sent as a turn, and are delivered with the user\'s next turn or task_wait');
  test.todo('notices and automations are addressed to orchestrator.agentId');
  test.todo('confirm.ts rejects an old template mention plus an old "yes" from before the adoption boundary, a proposal before the boundary, and plugin-queued text');
});

describe('two clients (blocked on package 2)', () => {
  test.todo('two overlapping approve_team / adopt / attach calls on one team are serialized and idempotent: one team, one yes');
});
