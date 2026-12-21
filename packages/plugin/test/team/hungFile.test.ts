// What was told about a hung member is kept in the team's folder, for readers outside the plugin (G11, N1b).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { clearHung, holds, HUNG_FILE, readHung, setHung, type HungRecord } from '../../server/team/hungFile';

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'agent-teams-hung-')); });
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const record = (label: string, extra: Partial<HungRecord> = {}): HungRecord => ({ label, agentId: `a-${label}`, turnStartedAt: 1000, toldAt: 2000, line: `${label} has been in one turn for 40 min with no change.`, ...extra });

test('a record is set, read back, replaced for the same member and cleared', () => {
  expect(readHung(folder)).toEqual([]);
  setHung(folder, record('coder-1'));
  setHung(folder, record('coder-2'));
  setHung(folder, record('coder-1', { turnStartedAt: 5000 }));
  expect(readHung(folder).map(r => [r.label, r.turnStartedAt])).toEqual([['coder-2', 1000], ['coder-1', 5000]]);
  clearHung(folder, 'coder-2');
  clearHung(folder, 'nobody');
  expect(readHung(folder).map(r => r.label)).toEqual(['coder-1']);
});

test('a missing, garbled or wrongly shaped file is no record, never an error', () => {
  expect(readHung(join(folder, 'nope'))).toEqual([]);
  writeFileSync(join(folder, HUNG_FILE), 'not json');
  expect(readHung(folder)).toEqual([]);
  writeFileSync(join(folder, HUNG_FILE), JSON.stringify([{ label: 1 }, record('ok'), 'x']));
  expect(readHung(folder).map(r => r.label)).toEqual(['ok']);
});

test('a record holds only for the roster\'s agent, while it runs, until a later turn begins', () => {
  const r = record('a', { turnStartedAt: 1000 });
  const now = { agentId: 'a-a', running: true, moved: 1000 };
  expect(holds(r, now)).toBe(true);
  expect(holds(r, { ...now, moved: 400 })).toBe(true);
  expect(holds(r, { ...now, moved: undefined })).toBe(false);
  expect(holds(r, { ...now, moved: Number.NaN })).toBe(false);
  expect(holds(r, { ...now, moved: 1001 })).toBe(false);
  expect(holds(r, { ...now, running: false })).toBe(false);
  expect(holds(r, { ...now, agentId: 'a-other' })).toBe(false);
  expect(holds(r, { ...now, agentId: undefined })).toBe(false);
});
