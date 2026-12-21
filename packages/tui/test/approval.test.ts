import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Exec } from '../src/actions';
import { approvalOptions, approvalRow, approvalToast, approveAllMessage, changeApproval, MODE_TEXT } from '../src/approval';
import { loadTeams, type ApprovalMode } from '../src/locate';
import { tmpTeams } from './fixtures';

const team = (approval?: ApprovalMode) => ({ id: 't1', name: 'Team one', ...(approval ? { approval } : {}) });
const runner = (reply?: (args: string[]) => string) => {
  const calls: Array<[string, string[]]> = [];
  const run: Exec = async (file, args) => { calls.push([file, args]); return reply ? reply(args) : JSON.stringify({ team: 'Team one', from: 'orchestrator-only', to: args[3], changed: true }) + '\n'; };
  return { run, calls };
};

describe('the permission row reads the mode from the team record', () => {
  it('shows the charter\'s approval, and a team with none as the default the plugin assumes', () => {
    const { teamsDir, folder } = tmpTeams('ses_orch');
    expect(loadTeams(teamsDir)[0].approval).toBeUndefined();
    expect(approvalRow(undefined).right).toBe('orchestrator-only (default)');
    for (const mode of ['approve-all', 'orchestrator-only', 'everywhere'] as const) {
      fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({ id: 't1', name: 'Team one', directory: '/work', orchestrator: { sessionId: 'ses_orch' }, charter: { approval: mode } }));
      expect(loadTeams(teamsDir)[0].approval).toBe(mode);
      expect(approvalRow(mode)).toMatchObject({ label: 'Permissions', right: mode });
    }
  });

  it('ignores a mode it does not know, and marks approve-all as the one to look at', () => {
    const { teamsDir, folder } = tmpTeams('ses_orch');
    fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({ id: 't1', orchestrator: { sessionId: 'ses_orch' }, charter: { approval: 'yolo' } }));
    expect(loadTeams(teamsDir)[0].approval).toBeUndefined();
    expect(approvalRow('approve-all').tone).toBe('warn');
    expect(approvalRow('everywhere').tone).toBe('base');
  });

  it('the modal lists every mode with its meaning, and marks the current one', () => {
    const options = approvalOptions('everywhere');
    expect(options.map(o => o.value).sort()).toEqual(['approve-all', 'everywhere', 'orchestrator-only']);
    expect(options.filter(o => o.footer === 'current').map(o => o.value)).toEqual(['everywhere']);
    expect(options.every(o => o.description === MODE_TEXT[o.value].description && o.description.length > 20)).toBe(true);
    expect(approvalOptions(undefined).filter(o => o.footer === 'current').map(o => o.value)).toEqual(['orchestrator-only']);
  });
});

describe('choosing a mode', () => {
  it('runs `agent-teams team approval <team> <mode> --json` and reports the change', async () => {
    const { run, calls } = runner();
    const result = await changeApproval({ team: team('orchestrator-only'), select: async () => 'everywhere', confirm: async () => { throw new Error('asked'); }, agentTeamsCli: '/bin/at', run });
    expect(calls).toEqual([['/bin/at', ['team', 'approval', 't1', 'everywhere', '--json']]]);
    expect(result).toMatchObject({ to: 'everywhere', changed: true });
    expect(approvalToast(result!)).toBe('Permission mode: orchestrator-only → everywhere. It applies to the next request.');
  });

  it('asks for a confirmation before approve-all, and runs nothing when it is refused', async () => {
    const { run, calls } = runner();
    const asked: string[] = [];
    const refused = await changeApproval({ team: team('orchestrator-only'), select: async () => 'approve-all', confirm: async message => { asked.push(message); return false; }, run });
    expect(refused).toBeUndefined();
    expect(asked).toEqual([approveAllMessage('Team one')]);
    expect(calls).toEqual([]);

    const allowed = await changeApproval({ team: team('orchestrator-only'), select: async () => 'approve-all', confirm: async () => true, run });
    expect(calls).toEqual([['agent-teams', ['team', 'approval', 't1', 'approve-all', '--yes', '--json']]]);
    expect(allowed?.to).toBe('approve-all');
  });

  it('leaving approve-all asks nothing, and sends no --yes', async () => {
    const { run, calls } = runner();
    await changeApproval({ team: team('approve-all'), select: async () => 'everywhere', confirm: async () => { throw new Error('asked'); }, run });
    expect(calls[0][1]).not.toContain('--yes');
  });

  it('a closed modal and the mode the team already has run nothing', async () => {
    const { run, calls } = runner();
    expect(await changeApproval({ team: team('everywhere'), select: async () => undefined, confirm: async () => true, run })).toBeUndefined();
    const same = await changeApproval({ team: team('everywhere'), select: async () => 'everywhere', confirm: async () => true, run });
    expect(same).toMatchObject({ changed: false });
    expect(approvalToast(same!)).toBe('Permission mode is already everywhere.');
    expect(await changeApproval({ team: team(), select: async () => 'orchestrator-only', confirm: async () => true, run })).toMatchObject({ changed: false });
    expect(calls).toEqual([]);
  });

  it('a refusal by the plugin reaches the user as its reason', async () => {
    const run: Exec = async () => { throw new Error('agent-teams: Team T has no approved charter yet, so no mode to change: approve a team first.'); };
    await expect(changeApproval({ team: team(), select: async () => 'everywhere', confirm: async () => true, run })).rejects.toThrow('no approved charter');
    const { approvalFailure } = await import('../src/approval');
    expect(approvalFailure(new Error('agent-teams: Team T has no approved charter yet, so no mode to change: approve a team first.'))).toBe('Could not change the permission mode: Team T has no approved charter yet, so no mode to change: approve a team first.');
  });
});
