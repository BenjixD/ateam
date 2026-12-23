import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { RosterMember, Team } from '../../server/model';
import { renderTeamFile } from '../../server/model/teamFile';
import { buildCharter, markCharterMember } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';

// The built-in pins no model; the reviewers get one here to see the table's Model and Provider columns.
const fullTeam = () => parseTemplate(readFileSync(fileURLToPath(new URL('../../templates/full-team.md', import.meta.url)), 'utf8')
  .replace('## reviewer x2\n', '## reviewer x2\nmodel: openai/gpt-5.6-sol\nprovider: opencode\n')).template!;
const PATH = '/state/teams/big-change/TEAM.md';

const member = (label: string, extra: Partial<RosterMember> = {}): RosterMember => ({ label, serverId: 'srv_1', agentId: `a-${label}`, provider: 'opencode', addedAt: '2026-12-11T09:00:00Z', ...extra });
const teamOf = (extra: Partial<Team> = {}): Team => ({
  id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: '2026-12-11T09:00:00Z',
  members: [member('orchestrator', { paneSessionId: 'pane-0' })], ...extra,
});
const withCharter = (change?: (team: Team) => void): string => {
  const team = teamOf({ charter: buildCharter(fullTeam(), undefined, '2026-12-11T14:02:00.000Z') });
  change?.(team);
  return renderTeamFile(team, PATH);
};

describe('TEAM.md of a team with a charter', () => {
  test('has a Charter section before the Team table', () => {
    const text = withCharter();
    const order = ['## Charter', '## Team', '## How everyone works'].map(h => text.indexOf(h));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain('Template: full-team · Approval: supervised · Approved: 2026-12-11 14:02 UTC');
    expect(text).toContain('Rules: coders own disjoint files');
    expect(text).toContain('Authority: the orchestrator changes the team and tells the user. The watcher only proposes');
    expect(text).toContain('the "When done" column of the Team table');
    expect(text).toContain('Permissions: one control for folders, commands, outside posts (slack, atlassian, GitHub comments and merges): automatic goes ahead, supervised asks the user once');
    expect(text).not.toContain('external: auto');
  });

  test('says where the file is, the team id and the directory', () => {
    const text = withCharter();
    expect(text).toContain(`(${PATH})`);
    expect(text).toContain('- Team id: big-change');
    expect(text).toContain('- Working directory: /repo');
  });

  test('the Team table has Model, State and Talks to columns, and lists members that have not started', () => {
    const text = withCharter();
    expect(text).toContain('| Member | Role | Model | State | When done | Talks to | Provider | Agent (server/id) | Pane |');
    expect(text).toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned | retires when done | orchestrator, reviewer-1..2 | — | — | — |');
    expect(text).toContain('| reviewer-2 | Reviews coders\' PRs against the task and the rules | openai/gpt-5.6-sol | planned | stays on call | orchestrator, coder-1..3 | opencode | — | — |');
    expect(text).toMatch(/\| watcher \|[^\n]*\| stays on call \| orchestrator \|/);
  });

  test('the orchestrator shows as active with its agent and pane, and no When done', () => {
    expect(withCharter()).toMatch(/\| orchestrator \| Plans the work[^\n]*\| active \| — \| — \| opencode \| srv_1\/a-orchestrator \| pane-0 \|/);
  });

  test('a launched member shows its state, agent and pane', () => {
    const text = withCharter(team => {
      const coder = member('coder-1', { model: 'claude-sonnet-5-5', paneSessionId: 'pane-7', role: 'Codes' });
      team.members.push(coder);
      markCharterMember(team.charter!, 'coder-1', 'active', undefined, coder);
    });
    expect(text).toMatch(/\| coder-1 \| Codes \| claude-sonnet-5-5 \| active \| retires when done \|[^\n]*\| opencode \| srv_1\/a-coder-1 \| pane-7 \|/);
    expect(text).not.toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned');
  });

  test('a member without a pane has none shown', () => {
    const text = withCharter(team => { team.members.push(member('coder-2', { provider: 'claude' })); });
    expect(text).toMatch(/\| coder-2 \|[^\n]*\| claude \| srv_1\/a-coder-2 \| — \|/);
  });

  test('retire: keep and external: auto change the wording', () => {
    const team = teamOf({ charter: buildCharter({ ...fullTeam(), retire: 'keep' as const, external: 'auto' as const }) });
    const text = renderTeamFile(team, PATH);
    expect(text).toContain('This team keeps everyone (`retire: keep`).');
    expect(text).toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned | stays on call |');
    expect(text).toContain('The charter also says `external: auto` (an older setting)');
  });

  test('the code-change rule says to push and open a PR', () => {
    const text = withCharter();
    expect(text).toContain('Push your branch and open a PR before you report done');
    expect(text).not.toContain("don't push or open a PR unless the user asks");
  });
});

describe('TEAM.md of a team without a charter', () => {
  const text = renderTeamFile(teamOf({ description: 'A big change' }), PATH);

  test('has no Charter section and a shorter table', () => {
    expect(text).not.toContain('## Charter');
    expect(text).toContain('| Member | Role | Model | Provider | Agent (server/id) | Pane |');
    expect(text).toContain('- About: A big change');
  });

  test('keeps the code-change rule that waits for the user', () => {
    expect(text).toContain("don't push or open a PR unless the user asks");
  });

  test('leaves out what belongs to phase 3: task tools, A2A, agent cards', () => {
    expect(text).not.toMatch(/task_list|task_send|A2A|agent-card|iterm-mcp/);
  });
});

describe('cells', () => {
  test('a pipe or a newline in a role does not break the table', () => {
    const text = renderTeamFile(teamOf({ members: [member('orchestrator'), member('coder', { role: 'a | b\nc' })] }), PATH);
    expect(text).toContain('| coder | a \\| b c |');
  });
});

describe('TEAM.md: worktrees and retired members', () => {
  test('lists where members work and who retired, with how to bring them back', () => {
    const text = withCharter(team => {
      team.members.push(member('coder-1', { worktree: { path: '/wt/coder-1', branch: 'feat/coder-1', repo: '/repo' } }));
      markCharterMember(team.charter!, 'coder-1', 'active', undefined, team.members[1]);
      markCharterMember(team.charter!, 'reviewer-1', 'retired', { serverId: 'srv_1', agentId: 'a-r', branch: 'feat/reviewer', retiredAt: '2026-12-11T15:30:00.000Z', summary: 'Reviewed the PR' });
    });
    expect(text).toContain('## Worktrees and retired members');
    expect(text).toContain('- coder-1: worktree /wt/coder-1, branch feat/coder-1');
    expect(text).toContain('- reviewer-1: retired 2026-12-11 15:30: Reviewed the PR (branch feat/reviewer); the orchestrator can resume it');
  });

  test('no section for a team with neither', () => {
    expect(withCharter()).not.toContain('Worktrees and retired members');
  });
});
