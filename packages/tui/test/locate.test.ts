import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTeams, teamForSession } from '../src/locate';
import { tmpTeams } from './fixtures';

describe('the locator', () => {
  it('finds the team whose orchestrator is the session, and no team for another session', () => {
    const { teamsDir } = tmpTeams('ses_orch');
    const teams = loadTeams(teamsDir);
    expect(teamForSession(teams, 'ses_orch')?.id).toBe('t1');
    expect(teamForSession(teams, 'ses_other')).toBeUndefined();
  });

  it('skips a folder that is no team, one without an orchestrator session, and a half-written team.json', () => {
    const { teamsDir } = tmpTeams('ses_orch');
    fs.mkdirSync(path.join(teamsDir, 'empty'));
    fs.mkdirSync(path.join(teamsDir, 'nosession'));
    fs.writeFileSync(path.join(teamsDir, 'nosession', 'team.json'), JSON.stringify({ id: 'n', orchestrator: {} }));
    fs.mkdirSync(path.join(teamsDir, 'broken'));
    fs.writeFileSync(path.join(teamsDir, 'broken', 'team.json'), '{"id":');
    expect(loadTeams(teamsDir).map(t => t.id)).toEqual(['t1']);
  });

  it('finds nothing in a missing folder', () => {
    expect(loadTeams('/nonexistent/teams')).toEqual([]);
  });
});
