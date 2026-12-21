// The ledger of resume notes put in opencode sessions: written down, so that each can be taken out again, and only that entry.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { NoteLedger } from '../../server/compaction';

let root: string;
let removed: Array<[string, string]>;
let failing: Set<string>;
let logs: string[];
let ledger: NoteLedger;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-measure-'));
  removed = []; failing = new Set(); logs = [];
  ledger = new NoteLedger({ folder: id => { const dir = join(root, id); mkdirSync(dir, { recursive: true }); return dir; }, remove: async (session, key) => { if (failing.has(session)) throw new Error('opencode answered 500'); removed.push([session, key]); }, log: m => logs.push(m) });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (team: string) => JSON.parse(readFileSync(join(root, team, 'resume-notes.json'), 'utf8'));

describe('the note ledger', () => {
  test('records a note per agent (a newer one replaces it) in the team folder, and removes exactly the plugin\'s key from that session', async () => {
    ledger.record('t1', 'a1', 'coder', 'ses_1');
    ledger.record('t1', 'a1', 'coder', 'ses_1b');
    ledger.record('t1', 'a2', 'tester', 'ses_2');
    expect(file('t1')).toEqual({ a1: { label: 'coder', session: 'ses_1b' }, a2: { label: 'tester', session: 'ses_2' } });
    expect(await ledger.clearAgent('t1', 'a1')).toBe(true);
    expect(removed).toEqual([['ses_1b', 'team-resume']]);
    expect(file('t1')).toEqual({ a2: { label: 'tester', session: 'ses_2' } });
    expect(ledger.has('t1', 'a1')).toBe(false);
    expect(await ledger.clearAgent('t1', 'a1')).toBe(true);
    expect(removed).toHaveLength(1);
  });

  test('by member label, and for a whole team (not another team\'s)', async () => {
    ledger.record('t1', 'a1', 'coder', 'ses_1');
    ledger.record('t1', 'a2', 'orchestrator', 'ses_2');
    ledger.record('t2', 'a3', 'coder', 'ses_3');
    await ledger.clearMember('t1', 'coder');
    expect(removed).toEqual([['ses_1', 'team-resume']]);
    await ledger.clearTeam('t1');
    expect(removed).toEqual([['ses_1', 'team-resume'], ['ses_2', 'team-resume']]);
    expect(file('t2')).toEqual({ a3: { label: 'coder', session: 'ses_3' } });
  });

  test('a removal that fails stays recorded, is logged and is tried again; the others still go', async () => {
    ledger.record('t1', 'a1', 'coder', 'ses_1');
    ledger.record('t1', 'a2', 'tester', 'ses_2');
    failing.add('ses_1');
    expect(await ledger.clearTeam('t1')).toBe(false);
    expect(removed).toEqual([['ses_2', 'team-resume']]);
    expect(file('t1')).toEqual({ a1: { label: 'coder', session: 'ses_1' } });
    expect(logs.join('\n')).toContain('coder: could not be removed from its session (opencode answered 500)');
    failing.clear();
    expect(await ledger.clearTeam('t1')).toBe(true);
    expect(removed).toHaveLength(2);
    expect(file('t1')).toEqual({});
  });

  test('a damaged ledger file is an empty one', async () => {
    mkdirSync(join(root, 't1'));
    writeFileSync(join(root, 't1', 'resume-notes.json'), '{not json');
    expect(await ledger.clearTeam('t1')).toBe(true);
    ledger.record('t1', 'a1', 'coder', 'ses_1');
    expect(file('t1')).toEqual({ a1: { label: 'coder', session: 'ses_1' } });
  });
});
