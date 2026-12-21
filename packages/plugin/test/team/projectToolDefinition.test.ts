import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { projectUpdateTool } from '../../server/team/projectTool';

// project_update is bound by name in each orchestrator session (see test/team/toolDefinitions.test.ts for why a changed definition
// must be deliberate and shipped with an opencode restart). G12 added `ascertain`, `ascertainPending` and `goal.directive` to its input and sentences to its description, so
// a running orchestrator that has the old definition bound refuses the new one until opencode restarts: merging that change needs the restart.
// G14 renamed the mode in the description (`approve-all`, then `autopilot`, is `automatic`): this needs an opencode restart. Change this value only on purpose; if the orchestrator-tools fingerprint of toolDefinitions.test.ts is on main, it carries the same value.
test('project_update stays what a running opencode server has bound, once G12 has shipped', () => {
  const tool = projectUpdateTool({} as never);
  const fingerprint = createHash('sha256').update(JSON.stringify({ name: tool.name, title: tool.title, description: tool.description, input: z.toJSONSchema(tool.input as z.ZodType) })).digest('hex').slice(0, 16);
  expect(fingerprint).toBe('6ced0c6f735db23c');
});
