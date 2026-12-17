import { describe, expect, test } from 'vitest';
import { checkBrief, keywords, teamText } from '../../server/team/briefCheck';
import type { Team } from '../../server/projects';

describe('the brief check', () => {
  test('keywords: lower case, 4+ letters, no common words or bare numbers, a plural -s dropped', () => {
    expect([...keywords('Please make the Reviewers check PR 1234 in iterm-mcp, thanks')]).toEqual(['reviewer', 'check', 'iterm']);
  });

  test('related when one meaningful word is shared; a brief with no meaningful word passes', () => {
    expect(checkBrief('Fix the iterm pane titles', 'agent-teams on iterm-mcp')).toEqual({ related: true, shared: ['iterm'] });
    expect(checkBrief('Book flights to Tokyo', 'agent-teams on iterm-mcp')).toMatchObject({ related: false, reason: expect.stringContaining('book, flight, tokyo') });
    expect(checkBrief('go on, do it', 'anything')).toEqual({ related: true, shared: [] });
  });

  test('the team text: project, request, name, rules and every member', () => {
    const team = {
      id: 't', name: 'Pane names', workspaceId: 'w', directory: '/d', serverId: 's', createdAt: 'now', members: [],
      project: { context: 'iterm-mcp shim', goals: [{ id: 'G1', text: 'Readable titles' }], outcomes: [] },
      charter: { template: 'solo-review', approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: [], externalRead: [], rules: 'Small commits', members: [{ label: 'coder', role: 'Implements', worktree: false, checks: [], start: 'now', state: 'planned', context: 'Use vitest' }] },
    } as unknown as Team;
    const text = teamText(team, 'the user asked about panes');
    for (const part of ['iterm-mcp shim', 'Readable titles', 'the user asked about panes', 'Pane names', 'Small commits', 'coder', 'Implements', 'Use vitest']) expect(text).toContain(part);
  });
});
