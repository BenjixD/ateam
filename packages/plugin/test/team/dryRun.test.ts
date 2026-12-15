import { defineAgentTool } from '@getpaseo/plugin/server';
import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { dryRunAnswer, withDryRun } from '../../server/team/dryRun';
import { settingsSchema } from '../../shared/settings';

const context = {} as never;

function tool() {
  const run = vi.fn(async () => ({ text: 'done' }));
  const definition = defineAgentTool({ name: 'launch_member', title: 'Launch', description: 'd', input: z.object({ member: z.string() }), execute: run });
  return { definition, run };
}

describe('dry run', () => {
  test('on: the tool answers without running', async () => {
    const { definition, run } = tool();
    const wrapped = withDryRun(definition, async () => true);
    const result = await wrapped.execute({ member: 'coder-1' }, context);
    expect(result).toEqual({ text: dryRunAnswer('launch_member') });
    expect(dryRunAnswer('launch_member')).toContain('launch_member was not executed');
    expect(run).not.toHaveBeenCalled();
  });

  test('off: the tool runs', async () => {
    const { definition, run } = tool();
    const wrapped = withDryRun(definition, async () => false);
    expect(await wrapped.execute({ member: 'coder-1' }, context)).toEqual({ text: 'done' });
    expect(run).toHaveBeenCalledOnce();
  });

  test('the setting is read on every call', async () => {
    const { definition, run } = tool();
    let on = true;
    const wrapped = withDryRun(definition, async () => on);
    await wrapped.execute({ member: 'a' }, context);
    on = false;
    await wrapped.execute({ member: 'a' }, context);
    expect(run).toHaveBeenCalledOnce();
  });

  test('keeps the definition: name, description and input', () => {
    const { definition } = tool();
    const wrapped = withDryRun(definition, async () => true);
    expect(wrapped.name).toBe('launch_member');
    expect(wrapped.description).toBe(definition.description);
    expect(wrapped.input).toBe(definition.input);
  });

  test('is off by default', () => {
    expect(settingsSchema.parse({}).dryRun).toBe(false);
  });
});
