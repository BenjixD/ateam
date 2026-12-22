import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Exec } from '../src/actions';
import { approvalOptions, approvalRow, approvalToast, changeApproval, autopilotMessage } from '../src/approval';
import { APPROVAL_TEXT, type ApprovalMode } from '../src/approvalNames';
import { loadTeams } from '../src/locate';
import { tmpTeams } from './fixtures';

const team = (approval?: ApprovalMode) => ({ id: 't1', name: 'Team one', ...(approval ? { approval } : {}) });
const runner = (reply?: (args: string[]) => string) => {
  const calls: Array<[string, string[]]> = [];
  const run: Exec = async (file, args) => { calls.push([file, args]); return reply ? reply(args) : JSON.stringify({ team: 'Team one', from: 'supervised', to: args[3], changed: true }) + '\n'; };
  return { run, calls };
};

describe('the permission row reads the mode from the team record', () => {
  it('shows the charter\'s approval, and a team with none as the default the plugin assumes', () => {
    const { teamsDir, folder } = tmpTeams('ses_orch');
    expect(loadTeams(teamsDir)[0].approval).toBeUndefined();
    expect(approvalRow(undefined)).toMatchObject({ label: 'Permissions', right: 'Supervised (default)' });
    for (const mode of ['autopilot', 'supervised', 'manual'] as const) {
      fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({ id: 't1', name: 'Team one', directory: '/work', orchestrator: { sessionId: 'ses_orch' }, charter: { approval: mode } }));
      expect(loadTeams(teamsDir)[0].approval).toBe(mode);
      expect(approvalRow(mode)).toMatchObject({ label: 'Permissions', right: APPROVAL_TEXT[mode].label });
    }
  });

  it.each([['approve-all', 'autopilot', 'Autopilot'], ['orchestrator-only', 'supervised', 'Supervised'], ['everywhere', 'manual', 'Manual']])('a team.json that says %s loads as %s and the row shows "%s"', (old, now, label) => {
    const { teamsDir, folder } = tmpTeams('ses_orch');
    fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({ id: 't1', orchestrator: { sessionId: 'ses_orch' }, charter: { approval: old } }));
    const approval = loadTeams(teamsDir)[0].approval;
    expect(approval).toBe(now);
    expect(approvalRow(approval).right).toBe(label);
    expect(Object.values(APPROVAL_TEXT).map(text => text.label)).toContain(label);
  });

  it('ignores a mode it does not know, and marks autopilot as the one to look at', () => {
    const { teamsDir, folder } = tmpTeams('ses_orch');
    fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({ id: 't1', orchestrator: { sessionId: 'ses_orch' }, charter: { approval: 'yolo' } }));
    expect(loadTeams(teamsDir)[0].approval).toBeUndefined();
    expect(approvalRow('autopilot').tone).toBe('warn');
    expect(approvalRow('manual').tone).toBe('base');
  });

  it('the modal lists every mode with its meaning, and marks the current one', () => {
    const options = approvalOptions('manual');
    expect(options.map(o => o.value).sort()).toEqual(['autopilot', 'manual', 'supervised']);
    expect(options.map(o => o.value)).toEqual(['autopilot', 'supervised', 'manual']);
    expect(options.map(o => [o.title, o.description])).toEqual([['Autopilot', '(auto approvals)'], ['Supervised', '(auto approvals for members only)'], ['Manual', '(manual approvals needed)']]);
    expect(options.filter(o => o.footer === 'current').map(o => o.value)).toEqual(['manual']);
    expect(options.every(o => o.description === APPROVAL_TEXT[o.value].meaning)).toBe(true);
    expect(approvalOptions(undefined).filter(o => o.footer === 'current').map(o => o.value)).toEqual(['supervised']);
  });
});

describe('choosing a mode', () => {
  it('runs `agent-teams team approval <team> <mode> --json` and reports the change', async () => {
    const { run, calls } = runner();
    const result = await changeApproval({ team: team('supervised'), select: async () => 'manual', confirm: async () => { throw new Error('asked'); }, agentTeamsCli: '/bin/at', run });
    expect(calls).toEqual([['/bin/at', ['team', 'approval', 't1', 'manual', '--json']]]);
    expect(result).toMatchObject({ to: 'manual', changed: true });
    expect(approvalToast(result!)).toBe('Permissions are now "Manual". It applies to the next request.');
  });

  it('asks for a confirmation before autopilot, and runs nothing when it is refused', async () => {
    const { run, calls } = runner();
    const asked: string[] = [];
    const refused = await changeApproval({ team: team('supervised'), select: async () => 'autopilot', confirm: async message => { asked.push(message); return false; }, run, agentTeamsCli: 'ateam' });
    expect(refused).toBeUndefined();
    expect(asked).toEqual([autopilotMessage('Team one')]);
    expect(calls).toEqual([]);

    const allowed = await changeApproval({ team: team('supervised'), select: async () => 'autopilot', confirm: async () => true, run, agentTeamsCli: 'ateam' });
    expect(calls).toEqual([['ateam', ['team', 'approval', 't1', 'autopilot', '--yes', '--json']]]);
    expect(allowed?.to).toBe('autopilot');
  });

  it('leaving autopilot asks nothing, and sends no --yes', async () => {
    const { run, calls } = runner();
    await changeApproval({ team: team('autopilot'), select: async () => 'manual', confirm: async () => { throw new Error('asked'); }, run });
    expect(calls[0][1]).not.toContain('--yes');
  });

  it('a closed modal and the mode the team already has run nothing', async () => {
    const { run, calls } = runner();
    expect(await changeApproval({ team: team('manual'), select: async () => undefined, confirm: async () => true, run })).toBeUndefined();
    const same = await changeApproval({ team: team('manual'), select: async () => 'manual', confirm: async () => true, run, agentTeamsCli: 'ateam' });
    expect(same).toMatchObject({ changed: false });
    expect(approvalToast(same!)).toBe('Permissions are already "Manual".');
    expect(await changeApproval({ team: team(), select: async () => 'supervised', confirm: async () => true, run })).toMatchObject({ changed: false });
    expect(calls).toEqual([]);
  });

  it('a refusal by the plugin reaches the user as its reason', async () => {
    const run: Exec = async () => { throw new Error('agent-teams: Team T has no approved charter yet, so no mode to change: approve a team first.'); };
    await expect(changeApproval({ team: team(), select: async () => 'manual', confirm: async () => true, run })).rejects.toThrow('no approved charter');
    const { approvalFailure } = await import('../src/approval');
    expect(approvalFailure(new Error('agent-teams: Team T has no approved charter yet, so no mode to change: approve a team first.'))).toBe('Could not change the permission mode: Team T has no approved charter yet, so no mode to change: approve a team first.');
  });
});
