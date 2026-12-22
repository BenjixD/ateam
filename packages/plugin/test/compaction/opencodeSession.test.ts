// The two things the idle compactor asks of opencode: the context of a session (its session store) and a compaction (its HTTP API).
import { describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotIdleError, opencodeAbort, opencodeCompact, opencodeInstruction, opencodeRemoveInstruction, opencodeContext } from '../../server/compaction';

describe('the context of a session', () => {
  const row = { assistantSeq: 43, userSeq: 40, promptTokens: 19339, compactionId: 'msg_c', compactionSeq: 53, compactionStatus: 'completed', compactionModel: JSON.stringify({ id: 'deepseek/x', providerID: 'openrouter', variant: 'default' }) };

  test('the last prompt, and the latest compaction with its status and model', async () => {
    const queries: string[] = [];
    const read = opencodeContext({ database: () => '/db', run: async (db, query) => { queries.push(`${db}|${query}`); return JSON.stringify([row]); } });
    expect(await read('ses_abc123')).toEqual({ promptTokens: 19339, assistantSeq: 43, userSeq: 40, compaction: { id: 'msg_c', seq: 53, status: 'completed', model: 'openrouter/deepseek/x' } });
    expect(queries[0]).toMatch(/^\/db\|with .*select .*session_id='ses_abc123'.*type='assistant'.*type='compaction'/);
  });

  test('the floor the latest compactions left, and what the latest one freed', async () => {
    const read = opencodeContext({ run: async () => JSON.stringify([{ ...row, floorTokens: 48461, lastBefore: 60000, lastAfter: 49798 }]) });
    expect(await read('ses_abc')).toMatchObject({ floorTokens: 48461, lastBefore: 60000, lastAfter: 49798 });
  });

  test('the SQL reads the floor from the first call after each of the last 3 completed compactions (sqlite3, a real store)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-teams-measure-'));
    const db = join(dir, 'o.db');
    const msg = (seq: number, type: string, data: object) => `insert into session_message values ('m${seq}','ses_s','${type}',${seq},0,0,'${JSON.stringify(data)}');`;
    const call = (seq: number, prompt: number) => msg(seq, 'assistant', { tokens: { input: 2, output: 5, cache: { read: prompt - 12, write: 10 } } });
    const comp = (seq: number, status: string) => msg(seq, 'compaction', { status, reason: 'manual', summary: 's' });
    const sql = ['create table session_message (id text, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);',
      call(1, 30000), comp(2, 'completed'), call(3, 40000), call(4, 90000), comp(5, 'completed'), call(6, 55000), call(7, 80000), comp(8, 'failed'), call(9, 82000),
      comp(10, 'completed'), call(11, 50000), call(12, 61000), comp(13, 'completed'), call(14, 0), call(15, 49000), call(16, 60000)].join('\n');
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('sqlite3', [db], { input: sql });
      const read = opencodeContext({ database: () => db });
      expect(await read('ses_s')).toMatchObject({ promptTokens: 60000, floorTokens: 49000, lastBefore: 61000, lastAfter: 49000 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a session with no compaction has none', async () => {
    const read = opencodeContext({ run: async () => JSON.stringify([{ assistantSeq: 3, promptTokens: 10, compactionId: null, compactionSeq: null }]) });
    expect(await read('ses_abc')).toEqual({ promptTokens: 10, assistantSeq: 3 });
  });

  test('an id that is not a session id runs no SQL, and a store that cannot be read says nothing', async () => {
    let ran = 0;
    const read = opencodeContext({ run: async () => { ran++; return '[]'; } });
    expect(await read("ses_x'; drop table session_v2; --")).toBeUndefined();
    expect(ran).toBe(0);
    expect(await opencodeContext({ run: async () => { throw new Error('no sqlite3'); } })('ses_a')).toBeUndefined();
    expect(await opencodeContext({ run: async () => 'nope' })('ses_a')).toBeUndefined();
  });
});

describe('asking for a compaction', () => {
  const PASSWORD = 'hunter2-secret';
  const base = {
    opencodePath: '/bin/opencode',
    serviceFile: () => JSON.stringify({ password: PASSWORD }),
    exec: async () => ({ code: 0, stdout: 'http://127.0.0.1:49374\n', stderr: '', timedOut: false }),
  };

  test('POSTs to the server `opencode service status` names, queued, with basic auth, and returns the compaction id', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const compact = opencodeCompact({ ...base, fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ data: { id: 'msg_1', type: 'compaction' } }), { status: 200 }); }) as never });
    expect(await compact('ses_abc')).toEqual({ id: 'msg_1' });
    expect(calls[0].url).toBe('http://127.0.0.1:49374/api/session/ses_abc/compact');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ delivery: 'queue' });
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`);
  });

  test('the guard is asked just before the request: when it says no, nothing is sent', async () => {
    let sent = 0;
    const compact = opencodeCompact({ ...base, fetch: (async () => { sent++; return new Response(JSON.stringify({ data: { id: 'msg_1' } }), { status: 200 }); }) as never });
    await expect(compact('ses_abc', () => false)).rejects.toBeInstanceOf(NotIdleError);
    expect(sent).toBe(0);
    expect(await compact('ses_abc', () => true)).toEqual({ id: 'msg_1' });
    expect(sent).toBe(1);
    // A guard that looks again (it asks other hosts) is waited for before anything goes out.
    expect(await compact('ses_abc', async () => { await new Promise(resolve => setTimeout(resolve, 5)); return true; })).toEqual({ id: 'msg_1' });
    expect(sent).toBe(2);
    await expect(compact('ses_abc', async () => { await new Promise(resolve => setTimeout(resolve, 5)); return false; })).rejects.toBeInstanceOf(NotIdleError);
    expect(sent).toBe(2);
  });

  test('an answer that is not ok is an error with the status and no password', async () => {
    const compact = opencodeCompact({ ...base, fetch: (async () => new Response('{}', { status: 401 })) as never });
    const error = await compact('ses_abc').catch(e => e as Error);
    expect((error as Error).message).toContain('401');
    expect((error as Error).message).not.toContain(PASSWORD);
  });

  test('a server that is not running, an answer with no id, and an id that is not a session id are errors', async () => {
    const down = opencodeCompact({ ...base, exec: async () => ({ code: 1, stdout: '', stderr: 'not running', timedOut: false }), fetch: (async () => { throw new Error('no call'); }) as never });
    await expect(down('ses_abc')).rejects.toThrow('not running');
    const empty = opencodeCompact({ ...base, fetch: (async () => new Response('{"data":{}}', { status: 200 })) as never });
    await expect(empty('ses_abc')).rejects.toThrow('no compaction id');
    await expect(empty('../../x')).rejects.toThrow('not an opencode session id');
  });

  test('a missing service.json sends no authorization header rather than failing', async () => {
    let headers: Record<string, string> = {};
    const compact = opencodeCompact({ ...base, serviceFile: () => { throw new Error('ENOENT'); }, fetch: (async (_u: string, init: RequestInit) => { headers = init.headers as Record<string, string>; return new Response('{"data":{"id":"m"}}', { status: 200 }); }) as never });
    await compact('ses_abc');
    expect(headers.authorization).toBeUndefined();
  });
});

describe('storing a text in a session\'s instructions', () => {
  const PASSWORD = 'hunter2-secret';
  const base = {
    opencodePath: '/bin/opencode',
    serviceFile: () => JSON.stringify({ password: PASSWORD }),
    exec: async () => ({ code: 0, stdout: 'http://127.0.0.1:49374\n', stderr: '', timedOut: false }),
  };

  test('PUTs the value to the entry of the session, with basic auth, on the server `opencode service status` names', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const put = opencodeInstruction({ ...base, fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('{}', { status: 200 }); }) as never });
    await put('ses_abc', 'team-resume', '## Resume note\n- Intent: x');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:49374/api/experimental/session/ses_abc/instructions/entries/team-resume');
    expect(calls[0].init.method).toBe('PUT');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ value: '## Resume note\n- Intent: x' });
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`);
  });

  test('refuses an id that is not a session id and a key that is not a plain key (nothing is sent), and an answer that is not ok is an error with no password', async () => {
    let sent = 0;
    const put = opencodeInstruction({ ...base, fetch: (async () => { sent++; return new Response('{}', { status: 401 }); }) as never });
    await expect(put('../etc', 'team-resume', 'x')).rejects.toThrow('session id');
    await expect(put('ses_abc', '../x', 'x')).rejects.toThrow('instruction key');
    expect(sent).toBe(0);
    const error = await put('ses_abc', 'team-resume', 'x').catch(e => e as Error);
    expect((error as Error).message).toContain('401');
    expect((error as Error).message).not.toContain(PASSWORD);
  });
});

describe('removing the entry again', () => {
  const PASSWORD = 'hunter2-secret';
  const base = {
    opencodePath: '/bin/opencode',
    serviceFile: () => JSON.stringify({ password: PASSWORD }),
    exec: async () => ({ code: 0, stdout: 'http://127.0.0.1:49374\n', stderr: '', timedOut: false }),
  };

  test('DELETEs only the keyed entry of the session, with basic auth; a session or entry that is gone is done, any other answer is an error with no password', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let status = 200;
    const remove = opencodeRemoveInstruction({ ...base, fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('{}', { status }); }) as never });
    await remove('ses_abc', 'team-resume');
    expect(calls[0].url).toBe('http://127.0.0.1:49374/api/experimental/session/ses_abc/instructions/entries/team-resume');
    expect(calls[0].init.method).toBe('DELETE');
    expect(calls[0].init.body).toBeUndefined();
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`);
    status = 404;
    await remove('ses_abc', 'team-resume');
    status = 500;
    const error = await remove('ses_abc', 'team-resume').catch(e => e as Error);
    expect((error as Error).message).toContain('500');
    expect((error as Error).message).not.toContain(PASSWORD);
  });

  test('refuses an id that is not a session id and a key that is not a plain key; nothing is sent', async () => {
    let sent = 0;
    const remove = opencodeRemoveInstruction({ ...base, fetch: (async () => { sent++; return new Response('{}'); }) as never });
    await expect(remove('../etc', 'team-resume')).rejects.toThrow('session id');
    await expect(remove('ses_abc', '../x')).rejects.toThrow('instruction key');
    expect(sent).toBe(0);
  });
});

describe('taking a compaction back', () => {
  const base = { opencodePath: '/bin/opencode', exec: async () => ({ code: 0, stdout: 'url: http://127.0.0.1:49374\n', stderr: '', timedOut: false }), serviceFile: () => JSON.stringify({ password: 'pw' }) };
  const serve = (inbox: unknown, answers: Record<string, number> = {}) => {
    const calls: string[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      const call = `${init.method} ${new URL(url).pathname.replace('/api/session/ses_a', '')}`;
      calls.push(call);
      return call === 'GET /inbox' ? new Response(JSON.stringify({ data: inbox }), { status: answers[call] ?? 200 }) : new Response('{}', { status: answers[call] ?? 200 });
    }) as never;
    return { calls, abort: opencodeAbort({ ...base, fetch: fetcher }) };
  };

  test('a compaction still in the inbox is cancelled there, and nothing is interrupted', async () => {
    const { calls, abort } = serve([{ id: 'msg_c1', type: 'compaction' }]);
    expect(await abort('ses_a', 'msg_c1', async () => true)).toBe('cancelled');
    expect(calls).toEqual(['GET /inbox', 'DELETE /inbox/msg_c1']);
  });

  test('one opencode has started is interrupted (without resume), but only while it is the session\'s running compaction', async () => {
    const running = serve([]);
    expect(await running.abort('ses_a', 'msg_c1', async () => true)).toBe('interrupted');
    expect(running.calls).toEqual(['GET /inbox', 'POST /interrupt']);
    const over = serve([{ id: 'msg_other' }]);
    expect(await over.abort('ses_a', 'msg_c1', async () => false)).toBe('gone');
    expect(over.calls).toEqual(['GET /inbox']);
  });

  test('a refusal is an error with the status; ids that are not opencode ids send nothing', async () => {
    await expect(serve([{ id: 'msg_c1' }], { 'DELETE /inbox/msg_c1': 500 }).abort('ses_a', 'msg_c1', async () => true)).rejects.toThrow('500');
    await expect(serve([], { 'POST /interrupt': 409 }).abort('ses_a', 'msg_c1', async () => true)).rejects.toThrow('409');
    await expect(serve([], { 'GET /inbox': 401 }).abort('ses_a', 'msg_c1', async () => true)).rejects.toThrow('401');
    const none = serve([]);
    await expect(none.abort('ses_a', '../x', async () => true)).rejects.toThrow('not an opencode');
    await expect(none.abort('../x', 'msg_c1', async () => true)).rejects.toThrow('not an opencode');
    expect(none.calls).toEqual([]);
  });
});
