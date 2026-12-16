import { describe, expect, test } from 'vitest';
import { firstPrompt, orchestratorConfig, startTeam } from '../../server/team/start';
import { fakePaseo } from '../helpers/fakes';

const input = { directory: '/repo', project: 'Big change' };

describe('orchestratorConfig', () => {
  test('opencode: mode, model and thinking are all passed explicitly', () => {
    expect(orchestratorConfig(input)).toEqual({ provider: 'opencode/anthropic/claude-opus-5-5', modeId: 'orchestrator', thinkingOptionId: 'medium' });
  });

  test('claude and codex start with the provider\'s own defaults, unless told otherwise', () => {
    expect(orchestratorConfig({ ...input, provider: 'claude' })).toEqual({ provider: 'claude' });
    expect(orchestratorConfig({ ...input, provider: 'codex', model: 'gpt-5.5', thinking: 'high' })).toEqual({ provider: 'codex/gpt-5.5', thinkingOptionId: 'high' });
  });

  test('options replace the opencode defaults one by one', () => {
    expect(orchestratorConfig({ ...input, model: 'openai/gpt-5.6-sol', mode: 'build' })).toEqual({ provider: 'opencode/openai/gpt-5.6-sol', modeId: 'build', thinkingOptionId: 'medium' });
  });
});

describe('startTeam', () => {
  test('makes the workspace, marks it as the team\'s, and creates the orchestrator in it', async () => {
    const paseo = fakePaseo();
    const started = await startTeam(paseo.api, { ...input, template: 'feature-team' });
    expect(paseo.calls.workspaceCreate).toEqual([{ source: { kind: 'directory', path: '/repo' }, title: 'Big change' }]);
    expect(paseo.calls.workspaceMetadata).toEqual([{ team: { project: 'Big change' } }]);
    expect(paseo.calls.agentCreate).toEqual([expect.objectContaining({
      workspaceId: 'wks_1',
      config: { provider: 'opencode/anthropic/claude-opus-5-5', modeId: 'orchestrator', thinkingOptionId: 'medium' },
      title: 'Orchestrator: Big change',
      metadata: { team: { project: 'Big change', label: 'orchestrator' } },
      prompt: expect.stringContaining('template \"feature-team\"'),
    })]);
    expect(started).toEqual({ project: 'Big change', workspaceId: 'wks_1', agentId: 'agent-1', provider: 'opencode/anthropic/claude-opus-5-5' });
  });

  test('--unattended marks only the orchestrator, so approve_team does not wait for a user (the eval); by default it is not set', async () => {
    const paseo = fakePaseo();
    await startTeam(paseo.api, input);
    await startTeam(paseo.api, { ...input, unattended: true });
    expect((paseo.calls.agentCreate as any[]).map(call => call.metadata)).toEqual([
      { team: { project: 'Big change', label: 'orchestrator' } },
      { team: { project: 'Big change', label: 'orchestrator', unattended: true } },
    ]);
  });

  test('changes no daemon setting: the plugin moves the members onto the team providers', async () => {
    const paseo = fakePaseo();
    await startTeam(paseo.api, input);
    expect(paseo.calls.configPatch).toEqual([]);
  });

  test('a request passed on by a plain session comes first in the orchestrator\'s prompt, with or without a template', async () => {
    const paseo = fakePaseo();
    await startTeam(paseo.api, { ...input, task: 'Kick off workers for docs/plan.md' });
    await startTeam(paseo.api, { ...input, template: 'feature-team', task: 'Kick off workers for docs/plan.md' });
    const prompts = (paseo.calls.agentCreate as any[]).map(call => call.prompt as string);
    expect(prompts[0]).toMatch(/^The user's request, passed on by the session that started this team:\n\nKick off workers for docs\/plan.md\n\nPick the template that fits/);
    expect(prompts[1]).toMatch(/Kick off workers for docs\/plan.md\n\nThe user started this team with the template "feature-team"/);
    expect(firstPrompt(undefined, '  ')).toBeUndefined();
  });

  test('extra MCP servers go on the orchestrator\'s config', async () => {
    const paseo = fakePaseo();
    const mcpServers = { 'iterm-mcp': { type: 'stdio' as const, command: 'node', args: ['stub.mjs'] } };
    await startTeam(paseo.api, { ...input, mcpServers });
    expect(paseo.calls.agentCreate[0]).toEqual(expect.objectContaining({ config: expect.objectContaining({ mcpServers }) }));
  });

  test('without a template the orchestrator gets no first prompt', async () => {
    const paseo = fakePaseo();
    await startTeam(paseo.api, input);
    expect(paseo.calls.agentCreate[0]).not.toHaveProperty('prompt');
    expect(firstPrompt(undefined)).toBeUndefined();
  });

  test('--provider claude starts a Claude orchestrator with the team metadata, the same hooks give it no pane', async () => {
    const paseo = fakePaseo();
    await startTeam(paseo.api, { ...input, provider: 'claude' });
    expect(paseo.calls.agentCreate[0]).toMatchObject({ config: { provider: 'claude' }, metadata: { team: { label: 'orchestrator' } } });
  });
});
