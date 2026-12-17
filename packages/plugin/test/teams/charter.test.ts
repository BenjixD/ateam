import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Charter, RosterMember } from '../../server/projects';
import { buildCharter, markCharterMember } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';

const shipped = (name: string) => readFileSync(fileURLToPath(new URL(`../../templates/${name}.md`, import.meta.url)), 'utf8');
const template = (name: string) => parseTemplate(shipped(name)).template!;
// The built-ins pin no model; these tests need pins to see them change.
const PIN = 'model: openai/gpt-5.6-sol\nprovider: opencode\n';
const pinnedFull = () => shipped('full-team')
  .replace(/(## research-adversary\n[\s\S]*?)(checks: researcher\n)/, `$1${PIN}$2`)
  .replace(/(## reviewer x2\n[\s\S]*?)(checks: coder-1)/, `$1${PIN}$2`);

describe('buildCharter', () => {
  test('copies the settings and members of a template, all planned', () => {
    const charter = buildCharter(template('full-team'), undefined, '2026-12-11T14:02:00.000Z');
    expect(charter).toMatchObject({ template: 'full-team', approval: 'orchestrator-only', retire: 'auto', external: 'ask', externalTools: ['slack', 'atlassian'], externalRead: [], approvedAt: '2026-12-11T14:02:00.000Z' });
    expect(charter.rules).toContain('Nothing merges');
    expect(charter.changes).toBeUndefined();
    expect(charter.members).toHaveLength(9);
    expect(charter.members.every(m => m.state === 'planned')).toBe(true);
    expect(charter.members.find(m => m.label === 'coder-1')).toMatchObject({ kind: 'developer', worktree: true, context: expect.stringContaining('Own only the files') });
  });

  test('a member keeps its explicit retire and has none otherwise', () => {
    const t = parseTemplate('---\nformat: 1\nname: t\napproval: everywhere\n---\n## coder\nrole: Codes\nretire: keep\n\n## reviewer\nrole: Reviews\n').template!;
    const [coder, reviewer] = buildCharter(t).members;
    expect(coder.retire).toBe('keep');
    expect('retire' in reviewer).toBe(false);
  });

  test('a changed retire shows in the draft\'s changes', () => {
    const base = template('feature-team');
    const draft = parseTemplate(shipped('feature-team').replace('start: on-demand\nretire: keep', 'start: on-demand')).template!;
    expect(buildCharter(draft, base).changes).toEqual(['researcher retire: keep → default']);
  });

  test('a draft records what it changed against the installed template', () => {
    const base = parseTemplate(pinnedFull()).template!;
    const draft = parseTemplate(pinnedFull()
      .replace(/\n## reviewer x2[\s\S]*?(?=\n## watcher)/, '\n## reviewer\nrole: Reviews coders\' PRs\nmodel: openai/gpt-5.6-sol\nprovider: opencode\nchecks: coder-1, coder-2, coder-3\n')
      .replace('approval: orchestrator-only', 'approval: everywhere')).template!;
    expect(buildCharter(draft, base).changes).toEqual(['1 reviewer removed', 'approval: orchestrator-only → everywhere']);
  });

  test('a fallback to Claude shows as a change', () => {
    const base = parseTemplate(pinnedFull()).template!;
    const draft = parseTemplate(pinnedFull().replace(/## research-adversary\n([\s\S]*?)model: openai\/gpt-5.6-sol\nprovider: opencode\n/, '## research-adversary\n$1')).template!;
    expect(buildCharter(draft, base).changes).toEqual(['research-adversary model: openai/gpt-5.6-sol → default', 'research-adversary provider: opencode → default']);
  });
});

describe('markCharterMember', () => {
  const launched = (label: string, extra: Partial<RosterMember> = {}): RosterMember => ({ label, serverId: 'srv_1', agentId: `agent-${label}`, provider: 'opencode', addedAt: '2026-12-11T09:00:00Z', ...extra });
  const charterOf = (): Charter => buildCharter(template('solo-review'));
  const find = (charter: Charter, label: string) => charter.members.find(m => m.label === label)!;

  test('sets the state of a listed member', () => {
    const charter = charterOf();
    markCharterMember(charter, 'coder', 'active');
    expect(find(charter, 'coder').state).toBe('active');
    markCharterMember(charter, 'coder', 'retired');
    expect(find(charter, 'coder').state).toBe('retired');
  });

  test('an active member takes the Paseo agent and pane it runs in', () => {
    const charter = charterOf();
    markCharterMember(charter, 'coder', 'active', undefined, launched('coder', { paneSessionId: 'pane-1' }));
    expect(find(charter, 'coder')).toMatchObject({ state: 'active', serverId: 'srv_1', agentId: 'agent-coder', paneSessionId: 'pane-1' });
    markCharterMember(charter, 'coder', 'active', undefined, launched('coder'));
    expect('paneSessionId' in find(charter, 'coder')).toBe(false);
  });

  test('stores resume info when retired and clears it when active again; a retired member keeps its agent but loses its pane', () => {
    const charter = charterOf();
    markCharterMember(charter, 'coder', 'active', undefined, launched('coder', { paneSessionId: 'pane-1' }));
    const resume = { serverId: 'srv_1', agentId: 'agent-coder', branch: 'feat/coder', retiredAt: '2026-12-11T10:00:00Z' };
    markCharterMember(charter, 'coder', 'retired', resume);
    expect(find(charter, 'coder')).toMatchObject({ state: 'retired', resume, serverId: 'srv_1', agentId: 'agent-coder' });
    expect('paneSessionId' in find(charter, 'coder')).toBe(false);
    markCharterMember(charter, 'coder', 'active');
    expect(find(charter, 'coder').resume).toBeUndefined();
  });

  test('appends a launched member the charter does not list', () => {
    const charter = charterOf();
    markCharterMember(charter, 'extra', 'active', undefined, launched('extra', { role: 'Helps', roleKind: 'research', model: 'claude-opus-4-5', provider: 'claude' }));
    expect(find(charter, 'extra')).toMatchObject({ role: 'Helps', kind: 'research', model: 'claude-opus-4-5', provider: 'claude', state: 'active', worktree: false, serverId: 'srv_1', agentId: 'agent-extra' });
  });

  test('ignores an unlisted label without details', () => {
    const charter = charterOf();
    markCharterMember(charter, 'other', 'active');
    expect(charter.members.map(m => m.label)).toEqual(['coder', 'reviewer']);
  });
});
