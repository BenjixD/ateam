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
  test('turns Paseo\'s own agent tools off, makes the workspace, and creates the orchestrator in it', async () => {
    const paseo = fakePaseo();
    const started = await startTeam(paseo.api, { ...input, template: 'feature-team' });
    expect(paseo.calls.configPatch).toEqual([{ tools: { groups: { orchestration: false } } }]);
    expect(paseo.calls.workspaceCreate).toEqual([{ source: { kind: 'directory', path: '/repo' }, title: 'Big change' }]);
    expect(paseo.calls.workspaceMetadata).toEqual([{ team: { project: 'Big change' } }]);
    expect(paseo.calls.agentCreate).toEqual([expect.objectContaining({
      workspaceId: 'wks_1',
      config: { provider: 'opencode/anthropic/claude-opus-5-5', modeId: 'orchestrator', thinkingOptionId: 'medium' },
      title: 'orchestrator',
      metadata: { team: { project: 'Big change', label: 'orchestrator' } },
      prompt: expect.stringContaining('template "feature-team"'),
    })]);
    expect(started).toEqual({ project: 'Big change', workspaceId: 'wks_1', agentId: 'agent-1', provider: 'opencode/anthropic/claude-opus-5-5', orchestrationDisabled: true });
  });

  test('never touches daemon.mcp.injectIntoAgents', async () => {
    const paseo = fakePaseo();
    await startTeam(paseo.api, input);
    expect(JSON.stringify(paseo.calls.configPatch)).not.toContain('injectIntoAgents');
  });

  test('leaves the config alone when orchestration is already off', async () => {
    const paseo = fakePaseo();
    paseo.config.orchestration = false;
    expect((await startTeam(paseo.api, input)).orchestrationDisabled).toBe(false);
    expect(paseo.calls.configPatch).toEqual([]);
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
