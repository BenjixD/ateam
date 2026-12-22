import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { TaskService } from '../../server/tasks';
import { agentCardTool, taskTools } from '../../server/team/taskTools';
import { tellUserTool } from '../../server/inbox/tellTool';
import { prReviewTool, prVerdictTool } from '../../server/team/prReview';
import { amendTeamTool, approveTeamTool } from '../../server/team/tools';
import { permissionTool } from '../../server/team/approvals';
import { mcpAuthTool } from '../../server/team/mcpSignIn';
import { launchMemberTool } from '../../server/team/launch';
import { projectUpdateTool } from '../../server/team/projectTool';
import { endTeamTool, resumeMemberTool, retireMemberTool } from '../../server/team/retireTools';
import { resetMemberTool } from '../../server/team/reset';
import { teamStateTool } from '../../server/team/teamStateTool';

// A running opencode server registers each Paseo tool once, by name, the first time a session binds it, and refuses a
// different definition of that name while any bound session (the orchestrator, a reviewer) still uses it: "Conflicting Paseo
// tool definition". The session then cannot be loaded, so Paseo archives the member again right after resume_member or
// launch_member unarchives it, until opencode restarts. A change to a member tool's name, title, description or input must
// therefore be deliberate (and shipped with an opencode restart): update the fingerprint below only then.
const fingerprint = (tool: { name: string; title?: string; description?: string; input: unknown }) =>
  createHash('sha256').update(JSON.stringify({ name: tool.name, title: tool.title, description: tool.description, input: z.toJSONSchema(tool.input as z.ZodType) })).digest('hex').slice(0, 16);

describe('member tool definitions', () => {
  test('stay what a running opencode server has bound', () => {
    const tools = Object.fromEntries(taskTools({} as TaskService).map(tool => [tool.name, fingerprint(tool)]));
    expect(tools).toEqual({
      task_send: 'b1cf5b319116db2b',
      task_get: '6ea7d8fac08517a5',
      task_list: '93c74d8ec29ff205',
      task_update: 'd00dda823e0579cb',
      task_reply: '8ce6b228475a0a96',
      task_cancel: '8e13030ffac5fe96',
      task_wait: 'b6ef779d4ce035c9',
    });
  });

  // tell_user is bound by every member of an always-on team. Its description is frozen: the guidance for one run (what to end the turn with)
  // belongs in the tool result and the prompt, which can change without a restart. Once the description was edited, the bridge refused the new
  // definition, and the watchdog's restart of opencode killed every running turn.
  test('tell_user stays what a running opencode server has bound', () => {
    const tool = tellUserTool({} as never, {} as never);
    expect(fingerprint(tool)).toBe('4d5c9729e53c3d58');
  });

  // A new member tool: its name is new, so a running opencode server binds it at the next restart; from then on its definition is frozen like the others.
  // Redefined once (T-1348: the repo, the capped text): an opencode server already running refuses the new definition until it is restarted.
  // Redefined again (T-1348 follow-up: only what every reviewer raised, no `event`) and `pr_verdict` added: both new to a running opencode server until it is restarted.
  test('pr_verdict and pr_review are what the opencode server will bind', () => {
    expect(fingerprint(prReviewTool({} as never, { folder: () => '' }))).toBe('e1d7754f6bd87030');
    expect(fingerprint(prVerdictTool({} as never, { folder: () => '' }))).toBe('3806d9f6d72b344a');
  });

  // The orchestrator's tools are bound the same way, by name, in each orchestrator session.
  test('the orchestrator tools stay what a running opencode server has bound', () => {
    const none = {} as never;
    const tools = [approveTeamTool(none, none), amendTeamTool(none, none), launchMemberTool(none), agentCardTool(none), teamStateTool(none, none, none), projectUpdateTool(none), retireMemberTool(none, none), resumeMemberTool(none, none), resetMemberTool(none, none), endTeamTool(none, none)];
    expect(Object.fromEntries(tools.map(tool => [tool.name, fingerprint(tool)]))).toEqual({
      approve_team: 'dd8fab84aeee2b60',
      amend_team: 'd4185f49845de13e',
      // `task` and `taskFile` were added (G19 C5: the first task rides in the launch): needs an opencode restart.
      launch_member: '67a1e655760225bb',
      agent_card: '5a3469672e70a2de',
      // The `notes` input and the description's wording changed on purpose (the decisions log is written, read on request): needs an opencode restart.
      team_state: '976a98f93d9f7957',
      // `approve-all` became `autopilot` in the description (needs an opencode restart).
      project_update: 'a1475b5012f820d1',
      retire_member: 'f12eceef8e59e55e',
      resume_member: 'd3f55aeb4f5f05c4',
      // New (G18): a tool the running orchestrator session has not bound yet appears after an opencode restart.
      reset_member: 'def403a42d390ebe',
      end_team: '9f924bc9f265c660',
    });
  });

  // Its description was reworded while the running server had not bound it: the old text is frozen here and the
  // guidance for read grants stays in the tool result and the prompt, so changing that guidance needs no opencode restart.
  test('team_permission stays what a running opencode server has bound', () => {
    expect(fingerprint(permissionTool({} as never, {} as never, {} as never))).toBe('316da04662a1c2c0');
  });

  // The orchestrator binds it once the sign-in flow is available.
  test('team_mcp_auth stays what a running opencode server has bound', () => {
    expect(fingerprint(mcpAuthTool({} as never, {} as never, {} as never))).toBe('fe35cd4f0efd877a');
  });
});
