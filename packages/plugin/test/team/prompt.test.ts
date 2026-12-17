import { describe, expect, test } from 'vitest';
import { ADOPTED_RULES, buildTeamPrompt, PROJECT_RULES, projectFileOf, REPORTING_RULES, ROUTING_RULES } from '../../server/team/prompt';

const input = (label: string, extra = {}) => ({ meta: { project: 'big-change', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates', ...extra });

describe('what the prompts say about reporting', () => {
  test('the orchestrator reports outcomes only, in a sentence, and workers give a one-sentence result', () => {
    for (const adopted of [false, true]) {
      const text = buildTeamPrompt(input('orchestrator', { adopted }));
      expect(text).toContain(REPORTING_RULES);
      expect(REPORTING_RULES).toMatch(/only an outcome/);
      expect(REPORTING_RULES).toMatch(/Say nothing when a worker starts, makes progress, finishes or is retired/);
    }
    expect(buildTeamPrompt(input('coder-1'))).toMatch(/one sentence of at most 200 characters/);
    expect(buildTeamPrompt(input('coder-1', { remoteHost: 'b' }))).toMatch(/one sentence of at most 200 characters/);
  });
});

describe('how the orchestrator answers', () => {
  test('it answers directly as fact, with no provenance preface, in the prompt and in the agent, and still delegates reading', () => {
    expect(ROUTING_RULES).toMatch(/State the answer to the user directly, as fact, with no preface about where it came from/);
    expect(ROUTING_RULES).toMatch(/I haven't read the code myself/);
    expect(ROUTING_RULES).toMatch(/keep a hedge only where the report itself was unsure/);
    expect(ROUTING_RULES).toMatch(/Do not read code/);
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(ROUTING_RULES);
  });
});

describe('the orchestrator\'s prompt', () => {
  test('a spawned orchestrator gets the routing rules and no adoption text', () => {
    const text = buildTeamPrompt(input('orchestrator'));
    expect(text).toContain(ROUTING_RULES);
    expect(text).not.toContain('adopted');
  });

  test('an adopted one is told it is the user\'s own session, how notices arrive, and that only a yes after adoption counts', () => {
    const text = buildTeamPrompt(input('orchestrator', { adopted: true }));
    expect(text).toContain(ADOPTED_RULES);
    expect(text).toContain('nothing was handed over');
    expect(text).toContain('never while they are typing');
    expect(text).toContain('task_wait');
    expect(text).toContain('explicit request for the team, or a yes they gave after the adoption');
    expect(text).toContain('do not loop task_wait');
    expect(buildTeamPrompt(input('orchestrator'))).toContain('Their changes arrive as prompts');
    expect(text).toContain('returns this session to a plain one');
    expect(text).toContain(ROUTING_RULES);
  });

  test('the adoption text comes before the charter paragraph', () => {
    const text = buildTeamPrompt(input('orchestrator', { adopted: true }));
    expect(text.indexOf('adopted as this team')).toBeLessThan(text.indexOf('The team has no approved charter yet'));
  });

  test('a member never gets it, adopted or not', () => {
    expect(buildTeamPrompt(input('coder-1', { adopted: true }))).not.toContain('adopted');
  });
});

describe('the project in the prompts', () => {
  test('the orchestrator is told where PROJECT.md is, to record and keep it current, and how an unrelated brief is confirmed', () => {
    for (const adopted of [false, true]) {
      const text = buildTeamPrompt(input('orchestrator', { adopted }));
      expect(text).toContain(PROJECT_RULES(projectFileOf('/t/TEAM.md')));
      expect(text).toContain('/t/PROJECT.md');
    }
    expect(PROJECT_RULES('/p')).toMatch(/`project_update`/);
    expect(PROJECT_RULES('/p')).toMatch(/after their yes call it again with unrelated: true/);
  });

  test('a member reads PROJECT.md; a remote member, which cannot, gets the goals and outcomes inline', () => {
    expect(buildTeamPrompt(input('coder-1'))).toContain('/t/PROJECT.md for the project your work moves forward');
    const team = { id: 'b', name: 'big-change', workspaceId: 'w', directory: '/d', serverId: 's', createdAt: 'now', members: [], project: { goals: [{ id: 'G1', text: 'Ship it' }], outcomes: [] } };
    const remote = buildTeamPrompt(input('coder-1', { remoteHost: 'b', team }));
    expect(remote).toContain('The project your work moves forward:\nGoals:\n- G1 Ship it');
    expect(remote).not.toContain('PROJECT.md');
  });
});
