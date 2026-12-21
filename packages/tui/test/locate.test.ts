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

  it('reads a stored approval of automatic as autopilot, and a free-form one as none', () => {
    const { teamsDir, folder } = tmpTeams('ses_orch');
    const approvalOf = (approval: unknown) => {
      fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({ id: 't1', orchestrator: { sessionId: 'ses_orch' }, charter: { approval } }));
      return loadTeams(teamsDir)[0].approval;
    };
    expect(approvalOf('automatic')).toBe('autopilot');
    expect(approvalOf('approve-all')).toBe('autopilot');
    expect(approvalOf('Automatic')).toBeUndefined();
    expect(approvalOf('yolo')).toBeUndefined();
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

describe('two teams name one session (the red dot that stayed red)', () => {
  const team = (id: string, over: Partial<import('../src/locate').TeamRef> = {}) => ({ id, name: id, folder: `/f/${id}`, directory: '/d', orchestratorSessionId: 'ses_x', ...over });

  it('the team that has not ended wins, whatever the order of the folders', () => {
    const ended = team('525a3a24', { endedAt: '2026-12-18T16:10:00Z', adoptedAt: '2026-12-18T16:09:00Z', orchestratorAgentId: 'gone' });
    const live = team('b042ae78', { adoptedAt: '2026-12-18T16:20:00Z', orchestratorAgentId: 'live' });
    expect(teamForSession([ended, live], 'ses_x')?.id).toBe('b042ae78');
    expect(teamForSession([live, ended], 'ses_x')?.id).toBe('b042ae78');
  });

  it('two live teams: the later adoption; a session with only an ended team has no team (no sidebar); ended and adopted times are read from team.json', () => {
    expect(teamForSession([team('a', { adoptedAt: '2026-12-18T10:00:00Z' }), team('b', { adoptedAt: '2026-12-18T11:00:00Z' })], 'ses_x')?.id).toBe('b');
    expect(teamForSession([team('e', { endedAt: 'x' })], 'ses_x')).toBeUndefined();
    expect(teamForSession([team('e', { endedAt: 'x' }), team('f', { endedAt: 'y' })], 'ses_x')).toBeUndefined();
    const { teamsDir, folder } = tmpTeams('ses_orch');
    const file = path.join(folder, 'team.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...raw, endedAt: '2026-12-18T16:10:00Z', orchestrator: { ...raw.orchestrator, adoptedAt: '2026-12-18T16:00:00Z' } }));
    expect(loadTeams(teamsDir)[0]).toMatchObject({ endedAt: '2026-12-18T16:10:00Z', adoptedAt: '2026-12-18T16:00:00Z' });
  });
});
