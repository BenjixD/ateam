import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { SHIPPED_TEMPLATES } from '../../server/teams/shipped';
import { TeamStore } from '../../server/team/store';
import { approveTeamTool } from '../../server/team/tools';
import type { Team } from '../../server/projects';
import { fakePaseo, hookAgent } from '../helpers/fakes';

let root: string;
let store: TeamStore;
let templates: string;

const team = (extra: Partial<Team> = {}): Team => ({
  id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: 'now',
  members: [
    { label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' },
    { label: 'coder', serverId: 'srv_1', agentId: 'c1', provider: 'claude', addedAt: 'now' },
  ],
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-tools-'));
  store = new TeamStore(join(root, 'teams'));
  templates = join(root, 'templates');
  mkdirSync(templates);
  writeFileSync(join(templates, 'solo-review.md'), SHIPPED_TEMPLATES['solo-review.md']);
  store.save(team());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const call = (input: { template: string }, label = 'orchestrator') => {
  const tool = approveTeamTool(store, async () => templates, () => new Date('2026-12-14T10:00:00Z'));
  return tool.execute(input, { agent: hookAgent({ id: 'o1', metadata: { team: { project: 'Big change', label } } }), paseo: fakePaseo().api, signal: new AbortController().signal });
};

describe('approve_team', () => {
  test('records the template as the charter; members already on the team become active', async () => {
    const result = await call({ template: 'solo-review' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Charter "solo-review" approved with 2 members: coder (active), reviewer (planned)');
    const charter = store.get('big-change')!.charter!;
    expect(charter).toMatchObject({ template: 'solo-review', approvedAt: '2026-12-14T10:00:00.000Z' });
    expect(charter.members.find(m => m.id === 'coder')).toMatchObject({ state: 'active', serverId: 'srv_1', agentId: 'c1' });
    expect(charter.members.map(m => m.id)).not.toContain('orchestrator');
  });

  test('rewrites TEAM.md with the charter', async () => {
    await call({ template: 'solo-review' });
    expect(readFileSync(store.teamFilePath('big-change'), 'utf8')).toContain('## Charter');
  });

  test('a draft path works, and its changes against the installed template are recorded', async () => {
    const draft = join(root, 'draft.md');
    writeFileSync(draft, SHIPPED_TEMPLATES['solo-review.md'].replace('approval: orchestrator-only', 'approval: everywhere'));
    const before = SHIPPED_TEMPLATES['solo-review.md'].match(/^approval: (.*)$/m)![1];
    await call({ template: draft });
    expect(store.get('big-change')!.charter!.changes).toEqual([`approval: ${before} → everywhere`]);
  });

  test('only the orchestrator may call it', async () => {
    const result = await call({ template: 'solo-review' }, 'coder');
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
    expect(store.get('big-change')!.charter).toBeUndefined();
  });

  test('an unknown template is an error that lists the available ones', async () => {
    const result = await call({ template: 'nope' });
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/Unknown team template "nope"\. Available: solo-review/) });
  });

  test('a second approval is refused', async () => {
    await call({ template: 'solo-review' });
    expect(await call({ template: 'solo-review' })).toMatchObject({ isError: true, text: expect.stringContaining('already has the charter "solo-review"') });
  });

  test('a team that is not recorded yet is an error to retry', async () => {
    rmSync(join(root, 'teams'), { recursive: true });
    expect(await call({ template: 'solo-review' })).toMatchObject({ isError: true, text: expect.stringContaining('not recorded yet') });
  });
});
