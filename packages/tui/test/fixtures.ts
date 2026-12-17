import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSnapshot, type Snapshot } from '../src/snapshot';

export const NOW = Date.parse('2026-12-17T12:00:00.000Z');
export const iso = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();

export const member = (label: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ label, state: 'active', agent: 'idle', openTasks: 0, ...over });

/** A snapshot.json of schema 1 as the Paseo plugin writes it (docs/snapshot.md). */
export function rawSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    generatedAt: iso(0),
    team: { id: 't1', name: 'Team one' },
    members: [
      member('coder-1', { agent: 'running', task: { id: 'T-1', state: 'working' }, openTasks: 1, lastActiveAt: iso(4), paneSessionId: 'P1' }),
      member('coder-2', { agent: 'idle', task: { id: 'T-2', state: 'working' }, openTasks: 1, lastActiveAt: iso(14), paneSessionId: 'P2' }),
      member('reviewer', { agent: 'idle', lastActiveAt: iso(40) }),
    ],
    trackedPRs: [
      { url: 'https://github.com/o/r/pull/46', repo: 'o/r', number: 46, member: 'coder-2', source: 'recorded' },
      { url: 'https://github.com/o/r/pull/47', repo: 'o/r', number: 47, member: 'coder-1', source: 'artifact' },
    ],
    needsYou: { permissions: [{ member: 'coder-1', text: 'coder-1 asks to run rm' }], decisions: [], questions: [], followUps: [] },
    teamRecords: { decisions: [], followUps: [] },
    goals: [],
    mergeOrder: [],
    cost: { members: [], totalUsd: 82.4, budget: { usd: 100, goal: 'G1' } },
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
