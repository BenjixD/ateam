import { describe, expect, test } from 'vitest';
import { baseProvider, ensureTeamProviders, isOpencode, ORCHESTRATION_TOOLS, teamProviderProfiles, toTeamProvider } from '../../server/team/providers';
import { fakePaseo } from '../helpers/fakes';

describe('provider names', () => {
  test('a provider, its team provider and one with a model have the same base', () => {
    expect(['opencode', 'opencode-team', 'opencode/anthropic/claude-opus-5-5', 'opencode-team/anthropic/x'].map(baseProvider)).toEqual(Array(4).fill('opencode'));
    expect(baseProvider('claude-team')).toBe('claude');
    expect(baseProvider('my-profile')).toBe('my-profile');
    expect(isOpencode('opencode-team')).toBe(true);
    expect(isOpencode('claude')).toBe(false);
    expect(isOpencode('opencode-fork')).toBe(false);
  });

  test('toTeamProvider moves the three providers to theirs and keeps the model; others have none', () => {
    expect(toTeamProvider('opencode')).toBe('opencode-team');
    expect(toTeamProvider('claude/claude-sonnet-5-5')).toBe('claude-team/claude-sonnet-5-5');
    expect(toTeamProvider('opencode/anthropic/claude-opus-5-5')).toBe('opencode-team/anthropic/claude-opus-5-5');
    expect(toTeamProvider('codex-team')).toBe('codex-team');
    expect(toTeamProvider('my-profile')).toBeUndefined();
    expect(toTeamProvider('opencode-fork')).toBeUndefined();
  });
});

describe('team provider profiles', () => {
  test('extend the three providers and name every orchestration tool, not the plugin\'s or schedules', () => {
    const profiles = teamProviderProfiles();
    expect(Object.keys(profiles)).toEqual(['opencode-team', 'claude-team', 'codex-team']);
    expect(profiles['claude-team']).toMatchObject({ extends: 'claude', paseoTools: { disabledTools: expect.arrayContaining(['create_agent', 'send_agent_prompt', 'list_agents', 'get_agent_status']) } });
    expect(profiles['claude-team'].paseoTools).not.toHaveProperty('enabled');
    expect(new Set(ORCHESTRATION_TOOLS).size).toBe(ORCHESTRATION_TOOLS.length);
    expect(ORCHESTRATION_TOOLS).not.toContain('approve_team');
    expect(ORCHESTRATION_TOOLS).not.toContain('create_schedule');
  });
});

describe('ensureTeamProviders', () => {
  test('adds the providers when they are missing, touching nothing else in the config', async () => {
    const paseo = fakePaseo();
    expect(await ensureTeamProviders(paseo.api)).toBe(true);
    expect(Object.keys(paseo.config.providers)).toEqual(['opencode-team', 'claude-team', 'codex-team']);
    const patch = JSON.stringify(paseo.calls.configPatch);
    expect(patch).not.toContain('injectIntoAgents');
    expect(patch).not.toContain('"tools"');
    expect(patch).not.toContain('orchestration"');
  });

  test('does nothing when they are there already, and repairs one that was changed', async () => {
    const paseo = fakePaseo();
    await ensureTeamProviders(paseo.api);
    paseo.calls.configPatch.length = 0;
    expect(await ensureTeamProviders(paseo.api)).toBe(false);
    expect(paseo.calls.configPatch).toEqual([]);
    paseo.config.providers['claude-team'] = { extends: 'claude', paseoTools: { enabled: false } };
    expect(await ensureTeamProviders(paseo.api)).toBe(true);
    expect(paseo.calls.configPatch).toEqual([{ providers: { 'claude-team': teamProviderProfiles()['claude-team'] } }]);
  });

  test('a tool Paseo added to the list later is added to an existing profile', async () => {
    const paseo = fakePaseo();
    paseo.config.providers = Object.fromEntries(Object.entries(teamProviderProfiles()).map(([id, p]) => [id, { ...p, paseoTools: { disabledTools: p.paseoTools.disabledTools.slice(1) } }]));
    expect(await ensureTeamProviders(paseo.api)).toBe(true);
  });
});
