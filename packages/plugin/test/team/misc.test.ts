import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { readTeamMeta, readWorkspaceTeam, teamMetaValue } from '../../server/team/meta';
import { TeamStore } from '../../server/team/store';
import type { Team } from '../../server/projects';

describe('team metadata', () => {
  test('reads metadata.team and ignores anything malformed', () => {
    expect(readTeamMeta({ team: { id: 'P', label: 'coder-1', paneSessionId: 'X' } })).toEqual({ teamId: 'P', label: 'coder-1', paneSessionId: 'X' });
    expect(readTeamMeta({ team: { id: 'P', label: 'coder-1' } })).toEqual({ teamId: 'P', label: 'coder-1' });
    // Metadata written before the rename keyed the team as `project`.
    expect(readTeamMeta({ team: { project: 'P', label: 'coder-1' } })).toEqual({ teamId: 'P', label: 'coder-1' });
    for (const bad of [undefined, null, {}, { team: 'x' }, { team: [] }, { team: { id: 'P' } }, { team: { id: '', label: 'a' } }, { team: { id: 1, label: 'a' } }]) {
      expect(readTeamMeta(bad as never)).toBeUndefined();
    }
  });

  test('round-trips, leaving out an absent pane', () => {
    expect(teamMetaValue({ teamId: 'P', label: 'a' })).toEqual({ id: 'P', label: 'a' });
    expect(readTeamMeta({ team: teamMetaValue({ teamId: 'P', label: 'a', paneSessionId: 'Z' }) })).toMatchObject({ paneSessionId: 'Z' });
  });

  test('a workspace names its team', () => {
    expect(readWorkspaceTeam({ team: { id: 'P' } })).toBe('P');
    expect(readWorkspaceTeam({ team: { project: 'P' } })).toBe('P');
    expect(readWorkspaceTeam({ team: {} })).toBeUndefined();
    expect(readWorkspaceTeam(undefined)).toBeUndefined();
  });
});

describe('TeamStore', () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const team = (): Team => ({ id: 'p', name: 'P', workspaceId: 'w', directory: '/d', serverId: 's', createdAt: 'now', members: [] });

  test('saves team.json and TEAM.md, reads them back, and updates in place', () => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-store-'));
    const store = new TeamStore(root);
    expect(store.get('p')).toBeUndefined();
    expect(store.update('p', () => { throw new Error('not called'); })).toBeUndefined();
    store.save(team());
    expect(store.get('p')).toEqual(team());
    expect(readFileSync(store.teamFilePath('p'), 'utf8')).toContain('# P — team');
    store.update('p', t => { t.members.push({ label: 'a', serverId: 's', agentId: 'x', provider: 'claude', addedAt: 'now' }); });
    expect(store.get('p')!.members).toHaveLength(1);
    expect(readFileSync(store.teamFilePath('p'), 'utf8')).toContain('| a |');
    expect(store.list().map(t => t.id)).toEqual(['p']);
  });

  test('the team id is the slug of the project name', () => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-store-'));
    expect(new TeamStore(root).idOf('Big Change!')).toBe('big-change');
  });
});
