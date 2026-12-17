// A session shows only its own team, and only what waits on the user is in Needs you (C7).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Core } from '../src/core';
import { adaptSnapshot } from '../src/snapshot';
import type { SnapshotFile } from '../src/snapshotFile';
import { rawSnapshot, tmpTeams } from './fixtures';

const decision = (id: string, text: string) => ({ id, text, at: '2026-12-17T10:00:00.000Z' });
const APPROVED = decision('D1', 'Team approved: feature-team with researcher starting now');

let cores: Core[] = [];
afterEach(() => {
  cores.forEach(core => core.stop());
  cores = [];
});

/** Two teams in one teams folder, each with its own orchestrator session and its own snapshot.json. */
function twoTeams() {
  const mine = tmpTeams('ses_mine');
  const other = path.join(mine.teamsDir, 't2');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'team.json'), JSON.stringify({ id: 't2', name: 'Team two', directory: '/work2', orchestrator: { sessionId: 'ses_other' } }));
  const write2 = (raw: unknown) => fs.writeFileSync(path.join(other, 'snapshot.json'), JSON.stringify(raw));
  const core = new Core({ teamsDir: mine.teamsDir, background: false, runGh: async () => '{}' });
  cores.push(core);
  core.start();
  return { mine, write2, core, other };
}

describe('each session shows only its own team', () => {
  it('another team\'s decision, recorded as team approved, is in that team\'s records and in nobody\'s Needs you', () => {
    const { mine, write2, core } = twoTeams();
    mine.write(rawSnapshot({ teamRecords: { decisions: [decision('D4', 'stricter review wins')], followUps: [] } }));
    write2(rawSnapshot({ team: { id: 't2', name: 'Team two' }, teamRecords: { decisions: [APPROVED], followUps: [] } }));
    core.attach('ses_mine');
    core.attach('ses_other');
    const mineView = core.view('ses_mine')!;
    const otherView = core.view('ses_other')!;
    if (!mineView.snapshot.ok || !otherView.snapshot.ok) throw new Error('both snapshots read');
    expect(mineView.snapshot.snapshot.records.decisions.map(d => d.id)).toEqual(['D4']);
    expect(JSON.stringify(mineView.snapshot.snapshot)).not.toContain('Team approved');
    expect(mineView.snapshot.snapshot.needsYou.map(n => n.kind)).toEqual(['permission']);
    expect(otherView.snapshot.snapshot.records.decisions.map(d => d.id)).toEqual(['D1']);
    expect(otherView.snapshot.snapshot.needsYou.map(n => n.text).join()).not.toContain('Team approved');
  });

  it('a snapshot.json that holds another team\'s file is refused, not shown', () => {
    const { mine, core } = twoTeams();
    mine.write(rawSnapshot({ team: { id: 't2', name: 'Team two' }, teamRecords: { decisions: [APPROVED], followUps: [] } }));
    core.attach('ses_mine');
    expect(core.view('ses_mine')!.snapshot).toMatchObject({ ok: false, reason: 'invalid', detail: expect.stringContaining('team t2, not t1') });
  });

  it('a session that is neither team\'s orchestrator sees nothing', () => {
    const { mine, core } = twoTeams();
    mine.write(rawSnapshot());
    expect(core.attach('ses_third')).toBeInstanceOf(Function);
    expect(core.view('ses_third')).toBeUndefined();
  });
});

describe('only what waits on the user is in Needs you', () => {
  it('a decision or follow-up the plugin lists in needsYou is shown; the records are not', () => {
    const file = rawSnapshot({
      needsYou: { permissions: [], decisions: [decision('D2', 'merge first?')], questions: [], followUps: [{ ...decision('F3', 'look at it'), for: 'user' }] },
      teamRecords: { decisions: [APPROVED], followUps: [{ ...decision('F2', 'rebase'), for: 'coder-2' }] },
    }) as unknown as SnapshotFile;
    const snapshot = adaptSnapshot(file);
    expect(snapshot.needsYou.map(n => n.text)).toEqual(['D2: merge first?', 'F3: look at it']);
    expect(snapshot.records.decisions.map(d => d.id)).toEqual(['D1']);
  });

  it('a file from before the split (no teamRecords) lists all its open decisions under needsYou: none is known to wait on the user', () => {
    const { teamRecords: _gone, ...old } = rawSnapshot({ needsYou: { permissions: [], decisions: [APPROVED], questions: [], followUps: [{ ...decision('F2', 'rebase'), for: 'coder-2' }] } });
    expect(adaptSnapshot(old as unknown as SnapshotFile).needsYou).toEqual([]);
  });
});
