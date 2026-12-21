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

  test('a removal that is pending does not erase the notes recorded meanwhile (another agent, or a newer note of the same one)', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slow = new NoteLedger({ folder: ledger['deps'].folder, remove: async (session, key) => { await gate; removed.push([session, key]); } });
    slow.record('t1', 'a1', 'coder', 'ses_1');
    const pending = slow.clearAgent('t1', 'a1');
    slow.record('t1', 'a2', 'tester', 'ses_2');
    release();
    await pending;
    expect(removed).toEqual([['ses_1', 'team-resume']]);
    expect(file('t1')).toEqual({ a2: { label: 'tester', session: 'ses_2' } });
    const again = slow.clearAgent('t1', 'a2');
    slow.record('t1', 'a2', 'tester', 'ses_3');
    await again;
    expect(file('t1')).toEqual({ a2: { label: 'tester', session: 'ses_3' } });
  });

  test('record says when the ledger could not be written (then no note may be put)', () => {
    const broken = new NoteLedger({ folder: () => join(root, 'a-file'), remove: async () => {}, log: m => logs.push(m) });
    writeFileSync(join(root, 'a-file'), 'x');
    expect(broken.record('t1', 'a1', 'coder', 'ses_1')).toBe(false);
    expect(logs.join('\n')).toContain('could not write the ledger');
    expect(ledger.record('t1', 'a1', 'coder', 'ses_1')).toBe(true);
  });

  test('clearInactive retries the notes of agents that are not active any more, and leaves the active ones and the orchestrator\'s', async () => {
    ledger.record('t1', 'a1', 'coder', 'ses_1');
    ledger.record('t1', 'a2', 'tester', 'ses_2');
    ledger.record('t1', 'a3', 'orchestrator', 'ses_3');
    failing.add('ses_1');
    expect(await ledger.clearInactive('t1', new Set(['a2']))).toBe(false);
    failing.clear();
    expect(await ledger.clearInactive('t1', new Set(['a2']))).toBe(true);
    expect(removed).toEqual([['ses_1', 'team-resume']]);
    expect(file('t1')).toEqual({ a2: { label: 'tester', session: 'ses_2' }, a3: { label: 'orchestrator', session: 'ses_3' } });
  });

  test('serial: an operation on a session waits for the one before it, and one that fails does not block the next', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = ledger.serial('ses_1', async () => { await gate; order.push('put'); });
    const failing = ledger.serial('ses_1', async () => { order.push('failing'); throw new Error('x'); }).catch(() => 'failed');
    const last = ledger.serial('ses_1', async () => { order.push('remove'); });
    const other = ledger.serial('ses_2', async () => { order.push('other'); });
    await other;
    expect(order).toEqual(['other']);
    release();
    await Promise.all([first, failing, last]);
    expect(order).toEqual(['other', 'put', 'failing', 'remove']);
  });

  test('sweep: the notes of an ended team and of members gone from a live team are retried without waiting for a turn; a team with none is not touched', async () => {
    ledger.record('ended', 'a1', 'orchestrator', 'ses_o');
    ledger.record('live', 'a2', 'coder', 'ses_c');
    ledger.record('live', 'a3', 'tester', 'ses_t');
    failing.add('ses_o');
    const teams = [
      { id: 'ended', endedAt: '2026-12-20T00:00:00Z', members: [] },
      { id: 'live', members: [{ agentId: 'a3' }] },
      { id: 'none', members: [] },
    ];
    await ledger.sweep(teams);
    expect(removed).toEqual([['ses_c', 'team-resume']]);
    expect(file('ended')).toEqual({ a1: { label: 'orchestrator', session: 'ses_o' } });
    failing.clear();
    await ledger.sweep(teams);
    expect(removed).toEqual([['ses_c', 'team-resume'], ['ses_o', 'team-resume']]);
    expect(file('ended')).toEqual({});
    expect(file('live')).toEqual({ a3: { label: 'tester', session: 'ses_t' } });
  });

  test('a damaged ledger file is an empty one', async () => {
    mkdirSync(join(root, 't1'));
    writeFileSync(join(root, 't1', 'resume-notes.json'), '{not json');
    expect(await ledger.clearTeam('t1')).toBe(true);
    ledger.record('t1', 'a1', 'coder', 'ses_1');
    expect(file('t1')).toEqual({ a1: { label: 'coder', session: 'ses_1' } });
  });
});
