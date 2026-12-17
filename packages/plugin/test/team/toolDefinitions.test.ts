import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { TaskService } from '../../server/tasks';
import { taskTools } from '../../server/team/taskTools';

// A running opencode server registers each Paseo tool once, by name, the first time a session binds it, and refuses a
// different definition of that name while any bound session (the orchestrator, a reviewer) still uses it: "Conflicting Paseo
// tool definition". The session then cannot be loaded, so Paseo archives the member again right after resume_member or
// launch_member unarchives it, until opencode restarts. A change to a member tool's name, title, description or input must
// therefore be deliberate (and shipped with an opencode restart): update the fingerprint below only then.
const fingerprint = (tool: ReturnType<typeof taskTools>[number]) =>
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
});
