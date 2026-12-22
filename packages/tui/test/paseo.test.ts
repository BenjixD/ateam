import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROW_WIDTH } from '../src/format';
import type { TeamRef } from '../src/locate';
import { judge, PaseoMonitor, paseoRow, probe, reconnect, reconnectMessage, TOOLS_FILE, type Ran, type Run } from '../src/paseo';
import { footerLines } from '../src/rows';

const SESSION = 'ses_d8087a0aeffeF7R9plmHWOF0SV';
const AGENT = 'b48fcb12-9002-438a-9325-0c51734e9cd6';
const done = (stdout = '', over: Partial<Ran> = {}): Ran => ({ code: 0, stdout, stderr: '', ...over });
const inspect = (Status: string, Archived = false) => done(JSON.stringify({ Status, Archived }));
const record = { agentId: AGENT, tools: ['task_send', 'task_wait'] };

const folder = (rec?: unknown) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-dot-'));
  if (rec !== undefined) fs.writeFileSync(path.join(dir, TOOLS_FILE), typeof rec === 'string' ? rec : JSON.stringify(rec));
  return dir;
};
const teamAt = (dir: string, agent: string | null = AGENT): TeamRef => ({ id: 't', name: 'T', folder: dir, directory: '/x', orchestratorSessionId: SESSION, ...(agent ? { orchestratorAgentId: agent } : {}) });
/** The row as drawn: dot and word, the right word at the edge of 36 columns. */
const capture = (state: Parameters<typeof paseoRow>[0], busy?: string) => {
  const row = paseoRow(state, busy);
  const left = `${row.glyph} ${row.label}`;
  return row.right ? left.padEnd(ROW_WIDTH - row.right.length) + row.right : left;
};

describe('the Paseo dot: judge', () => {
  it('green: the agent is idle or running and the tools record lists task_send', () => {
    for (const status of ['idle', 'running']) expect(judge(inspect(status), AGENT, record)).toMatchObject({ ok: true, label: 'connected' });
  });
  it('a missing record is unknown, not red: a bound, running agent is green (a session that opened before the record existed)', () => {
    for (const status of ['idle', 'running']) expect(judge(inspect(status), AGENT, undefined)).toMatchObject({ ok: true, label: 'connected' });
  });
  it('a missing record does not hide a real problem: a closed agent is still red', () => {
    expect(judge(inspect('closed'), AGENT, undefined)).toMatchObject({ ok: false, label: 'closed' });
  });
  it('red: closed, error, archived, unreachable, not found', () => {
    expect(judge(inspect('closed'), AGENT, record)).toMatchObject({ ok: false, label: 'closed' });
    expect(judge(inspect('error'), AGENT, record)).toMatchObject({ ok: false, label: 'error' });
    expect(judge(inspect('idle', true), AGENT, record)).toMatchObject({ ok: false, label: 'archived' });
    expect(judge({ code: null, stdout: '', stderr: '', error: 'spawn paseo ENOENT' }, AGENT, record)).toMatchObject({ ok: false, label: 'unreachable' });
    expect(judge({ code: 1, stdout: '', stderr: 'Error: agent not found\n' }, AGENT, record)).toMatchObject({ ok: false, label: 'not found' });
    expect(judge(done('not json'), AGENT, record)).toMatchObject({ ok: false, label: 'unreachable' });
  });
  it('red on real evidence: a record for this agent that lacks the team tools', () => {
    expect(judge(inspect('idle'), AGENT, { agentId: AGENT, tools: ['read'] })).toMatchObject({ ok: false, label: 'no tools' });
  });
  it('a record of another agent says nothing about this one: unknown, the agent state decides', () => {
    expect(judge(inspect('idle'), AGENT, { agentId: 'other', tools: ['read'] }).ok).toBe(true);
  });
});

describe('the Paseo dot: probe reads the agent and the team folder, not snapshot.json', () => {
  it('asks paseo about the orchestrator agent and reads the record', async () => {
    const calls: string[][] = [];
    const run: Run = async (file, args) => { calls.push([file, ...args]); return inspect('idle'); };
    expect((await probe(teamAt(folder(record)), run, 'paseo')).ok).toBe(true);
    expect(calls).toEqual([['paseo', 'agent', 'inspect', AGENT, '--json']]);
  });
  it('a broken record file reads as none; a team without an agent id is red without a call', async () => {
    const run: Run = async () => inspect('idle');
    expect(await probe(teamAt(folder('{broken')), run, 'paseo')).toMatchObject({ ok: true, label: 'connected' });
    const never: Run = async () => { throw new Error('no call expected'); };
    expect(await probe(teamAt(folder(), null), never, 'paseo')).toMatchObject({ ok: false, label: 'not bound' });
  });
});

describe('the Paseo row: text capture of the dots, within 36 columns', () => {
  const green = judge(inspect('idle'), AGENT, record);
  const unknown = judge(inspect('running'), AGENT, undefined);
  const red = judge(inspect('closed'), AGENT, record);
  const noTools = judge(inspect('idle'), AGENT, { agentId: AGENT, tools: [] });
  it('green: just the dot and Paseo', () => {
    expect(paseoRow(green)).toMatchObject({ glyph: '●', tone: 'ok', right: '' });
    expect(capture(green)).toBe('● Paseo');
  });
  it('unknown tools record: falls back to the agent state, green when bound and running', () => {
    expect(paseoRow(unknown)).toMatchObject({ glyph: '●', tone: 'ok', right: '' });
    expect(capture(unknown)).toBe('● Paseo');
  });
  it('red: one short word, whatever the reason', () => {
    expect(paseoRow(red)).toMatchObject({ glyph: '●', tone: 'bad', right: 'disconnected' });
    expect(capture(red)).toBe('● Paseo                 disconnected');
    expect(capture(noTools)).toBe('● Paseo                 disconnected');
  });
  it('checking, and reconnecting', () => {
    expect(capture(undefined)).toBe('◌ Paseo');
    expect(capture(red, 'reconnecting…')).toBe('◌ Paseo                 reconnecting');
  });
  it('every row fits 36 columns', () => {
    for (const state of [green, unknown, red, noTools, undefined]) expect(capture(state).length).toBeLessThanOrEqual(ROW_WIDTH);
  });
  it('the explanation and what the click runs are in the confirm dialog, not the row', () => {
    const text = reconnectMessage(red, SESSION);
    expect(text).toContain(`the orchestrator ${AGENT} is closed`);
    expect(text).toContain(`ateam team attach --session ${SESSION}`);
    expect(text).toContain('--recover');
    expect(reconnectMessage(green, SESSION)).toMatch(/looks connected/);
    expect(reconnectMessage(undefined, SESSION)).toMatch(/not been checked/);
  });
});

describe('the reconnect', () => {
  const recoverHint = 'closed and Paseo could not reload it (Cannot connect the Paseo tool bridge to OpenCode ... agent_refresh_failed); `team attach --recover` archives the record and imports the session again';
  const script = (answers: Ran[]) => {
    const calls: string[] = [];
    const run: Run = async (file, args) => { calls.push([file, ...args].join(' ')); return answers.shift()!; };
    return { calls, run };
  };

  it('runs team attach for this session and is done when it passes', async () => {
    const s = script([done('{"ok":true}')]);
    expect(await reconnect(SESSION, s.run, 'agent-teams', async () => { throw new Error('not asked'); })).toEqual({ ok: true, text: 'reconnected', recovered: false });
    expect(s.calls).toEqual([`agent-teams team attach --session ${SESSION} --json`]);
  });

  it('a failure that suggests --recover asks once, then runs it with --recover', async () => {
    const s = script([{ code: 1, stdout: '', stderr: `Error: ${recoverHint}\n` }, done('{"ok":true}')]);
    const asked: string[] = [];
    const result = await reconnect(SESSION, s.run, 'agent-teams', async why => { asked.push(why); return true; });
    expect(result).toEqual({ ok: true, text: 'reconnected (recovered)', recovered: true });
    expect(s.calls).toEqual([`agent-teams team attach --session ${SESSION} --json`, `agent-teams team attach --session ${SESSION} --recover --json`]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/tool bridge/);
  });

  it('the user says no to --recover: nothing more is run', async () => {
    const s = script([{ code: 1, stdout: '', stderr: `Error: ${recoverHint}\n` }]);
    const result = await reconnect(SESSION, s.run, 'agent-teams', async () => false);
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/^not recovered: /);
    expect(s.calls).toHaveLength(1);
  });

  it('--recover failing is reported, with its own reason', async () => {
    const s = script([{ code: 1, stdout: '', stderr: `${recoverHint}\n` }, { code: 1, stdout: JSON.stringify({ ok: false, checks: [{ name: 'agent is idle', ok: false, detail: 'closed' }, { name: 'team.json', ok: true }] }), stderr: '' }]);
    expect(await reconnect(SESSION, s.run, 'agent-teams', async () => true)).toEqual({ ok: false, text: '--recover failed: agent is idle: closed', recovered: true });
  });

  it('without a command named it runs ateam, and the agent-teams alias when ateam does not start', async () => {
    const fine = script([done('{"ok":true}')]);
    expect(await reconnect(SESSION, fine.run, undefined, async () => true)).toMatchObject({ ok: true });
    expect(fine.calls).toEqual([`ateam team attach --session ${SESSION} --json`]);
    const alias = script([{ code: null, stdout: '', stderr: '', error: 'spawn ateam ENOENT' }, done('{"ok":true}')]);
    expect(await reconnect(SESSION, alias.run, undefined, async () => true)).toMatchObject({ ok: true });
    expect(alias.calls).toEqual([`ateam team attach --session ${SESSION} --json`, `agent-teams team attach --session ${SESSION} --json`]);
    const failing = script([{ code: 1, stdout: '', stderr: 'Error: no adopted team\n' }]);
    expect((await reconnect(SESSION, failing.run, undefined, async () => true)).ok).toBe(false);
    expect(failing.calls).toHaveLength(1);
  });

  it('a failure that does not mention --recover is just reported; a program that does not start too', async () => {
    const s = script([{ code: 1, stdout: '', stderr: 'Error: no adopted team\n' }]);
    expect(await reconnect(SESSION, s.run, 'agent-teams', async () => true)).toEqual({ ok: false, text: 'Error: no adopted team', recovered: false });
    const missing = script([{ code: null, stdout: '', stderr: '', error: 'spawn agent-teams ENOENT' }]);
    expect((await reconnect(SESSION, missing.run, 'agent-teams', async () => true)).text).toMatch(/ENOENT/);
  });
});

describe('the monitor', () => {
  it('probes when watched, shows busy while reconnecting, and probes again after: red turns green', async () => {
    let status = 'closed';
    const calls: string[] = [];
    const run: Run = async (file, args) => {
      calls.push(`${file} ${args.slice(0, 2).join(' ')}`);
      if (args[0] === 'agent') return inspect(status);
      status = 'idle';
      return done('{"ok":true}');
    };
    const monitor = new PaseoMonitor({ run, background: false });
    const seen: (string | undefined)[] = [];
    monitor.onChange(() => seen.push(monitor.get(SESSION).busy ?? monitor.get(SESSION).state?.label));
    const stop = monitor.watch(SESSION, teamAt(folder(record)));
    await monitor.check(SESSION);
    expect(monitor.get(SESSION).state).toMatchObject({ ok: false, label: 'closed' });
    const result = await monitor.reconnect(SESSION, async () => true, async () => true);
    expect(result?.ok).toBe(true);
    expect(monitor.get(SESSION).state).toMatchObject({ ok: true, label: 'connected' });
    expect(monitor.get(SESSION).busy).toBeUndefined();
    expect(seen).toContain('reconnecting…');
    expect(calls).toContain('ateam team attach');
    stop();
  });
  it('the first confirm declined: no attach command runs, and nothing changes', async () => {
    const calls: string[] = [];
    const run: Run = async (file, args) => { calls.push(`${file} ${args.join(' ')}`); return inspect('closed'); };
    const monitor = new PaseoMonitor({ run, background: false });
    monitor.watch(SESSION, teamAt(folder(record)));
    await monitor.check(SESSION);
    calls.length = 0;
    const asked: string[] = [];
    expect(await monitor.reconnect(SESSION, async () => { asked.push('start'); return false; }, async () => { asked.push('recover'); return true; })).toBeUndefined();
    expect(asked).toEqual(['start']);
    expect(calls).toEqual([]);
    expect(monitor.get(SESSION).busy).toBeUndefined();
    expect(monitor.get(SESSION).last).toBeUndefined();
  });
  it('a session that is not watched is not probed', async () => {
    const monitor = new PaseoMonitor({ run: async () => { throw new Error('no call'); }, background: false });
    expect(await monitor.check('ses_other')).toBeUndefined();
  });
});

describe('the footer', () => {
  it('shows the session id after the run health; with no health, the id alone', () => {
    expect(footerLines('4 members · 1 PR', SESSION)).toEqual(['4 members · 1 PR', SESSION]);
    expect(footerLines(undefined, SESSION)).toEqual([SESSION]);
    expect(SESSION.length).toBeLessThanOrEqual(ROW_WIDTH);
  });
});
