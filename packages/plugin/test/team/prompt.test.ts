import { describe, expect, test } from 'vitest';
import { ADOPTED_RULES, buildTeamPrompt, ROUTING_RULES } from '../../server/team/prompt';

const input = (label: string, extra = {}) => ({ meta: { project: 'big-change', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates', ...extra });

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
    expect(text).toContain('accepts only a yes the user gave after the adoption');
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
