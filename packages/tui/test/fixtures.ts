import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSnapshot, type Snapshot } from '../src/snapshot';

export const NOW = Date.parse('2026-12-17T12:00:00.000Z');
export const iso = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();

export function rawSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    generatedAt: iso(0),
    team: { id: 't1', name: 'Team one', directory: '/work' },
    members: [
      { label: 'coder-1', state: 'running', task: { id: 'T-1', state: 'working' }, stateSince: iso(4), paneId: 'P1' },
      { label: 'coder-2', state: 'idle', task: { id: 'T-2', state: 'working' }, stateSince: iso(14), paneId: 'P2' },
      { label: 'reviewer', state: 'idle', stateSince: iso(40) },
    ],
    needsYou: [{ kind: 'permission', text: 'coder-1 asks to run rm', member: 'coder-1' }],
    trackedPRs: [
      { url: 'https://github.com/o/r/pull/46', member: 'coder-2', reviews: { approved: 2, required: 2 } },
      { url: 'https://github.com/o/r/pull/47', member: 'coder-1' },
    ],
    spend: { total: 82.4, cap: 100 },
    ...overrides,
  };
}

export function snapshot(overrides: Record<string, unknown> = {}): Snapshot {
  const read = parseSnapshot(JSON.stringify(rawSnapshot(overrides)));
  if (!read.ok) throw new Error(`bad fixture: ${read.reason}`);
  return read.snapshot;
}

export function tmpTeams(sessionId = 'ses_orch'): { teamsDir: string; folder: string; write(raw: unknown): void } {
  const teamsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-tui-'));
  const folder = path.join(teamsDir, 't1');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({ id: 't1', name: 'Team one', directory: '/work', orchestrator: { sessionId } }));
  return { teamsDir, folder, write: raw => fs.writeFileSync(path.join(folder, 'snapshot.json'), JSON.stringify(raw)) };
}
