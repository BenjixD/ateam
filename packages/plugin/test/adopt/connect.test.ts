import { createServer } from 'node:net';
import { describe, expect, test } from 'vitest';
import { callTimeoutMs, closeQuietly, connectDaemonClient, connectTimeoutMs, connectWithin, DaemonTimeoutError, DaemonUnreachableError, withDeadline } from '../../server/adopt/connect';
import { adoptPaseoOver, connectPaseo } from '../../server/adopt/paseo';
import { endTeamOver } from '../../server/team/endClient';

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

describe('connecting to a daemon that is down', () => {
  test('a refused connection fails with a plain message instead of retrying forever', async () => {
    const url = `ws://127.0.0.1:${await closedPort()}/ws`;
    const started = Date.now();
    await expect(connectDaemonClient(url, undefined, 5000)).rejects.toThrow(/cannot reach Paseo at ws:\/\/127\.0\.0\.1:\d+\/ws: is the daemon running/);
    expect(Date.now() - started).toBeLessThan(5000);
    await expect(connectPaseo(url)).rejects.toBeInstanceOf(DaemonUnreachableError);
  }, 15000);

  test('a daemon that never answers is given up on after the limit, and the attempt is abandoned', async () => {
    let abandoned = false;
    const started = Date.now();
    await expect(connectWithin(() => new Promise(() => {}), async () => { abandoned = true; }, 'ws://x/ws', 50)).rejects.toThrow(/no answer in/);
    expect(abandoned).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('a connection that works is left alone', async () => {
    let abandoned = false;
    await connectWithin(async () => {}, async () => { abandoned = true; }, 'ws://x/ws', 50);
    expect(abandoned).toBe(false);
  });

  test('the limit can be set from the environment', () => {
    expect(connectTimeoutMs({ AGENT_TEAMS_CONNECT_TIMEOUT_MS: '1500' })).toBe(1500);
    expect(connectTimeoutMs({ AGENT_TEAMS_CONNECT_TIMEOUT_MS: 'x' })).toBe(8000);
    expect(connectTimeoutMs({})).toBe(8000);
  });
});

const never = () => new Promise<never>(() => {});

describe('a daemon that stops answering', () => {
  test('a TCP peer that accepts the connection and never speaks: connect gives up at the limit', async () => {
    const sockets: import('node:net').Socket[] = [];
    const server = createServer(socket => { sockets.push(socket); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/ws`;
    const started = Date.now();
    try {
      await expect(connectDaemonClient(url, undefined, 300)).rejects.toBeInstanceOf(DaemonUnreachableError);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      sockets.forEach(s => s.destroy());
      await new Promise(resolve => server.close(resolve));
    }
  }, 15000);

  test('the deadline holds when the abandoned client\'s close never returns', async () => {
    const started = Date.now();
    await expect(connectWithin(never, never, 'ws://x/ws', 50)).rejects.toBeInstanceOf(DaemonUnreachableError);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('closeQuietly never throws and never waits more than its limit', async () => {
    const started = Date.now();
    await closeQuietly(never, 50);
    await closeQuietly(async () => { throw new Error('boom'); }, 50);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('withDeadline passes results and errors through, and times out a call that never answers', async () => {
    await expect(withDeadline(async () => 7, 1000, 'x', 'ws://h')).resolves.toBe(7);
    await expect(withDeadline(async () => { throw new Error('real'); }, 1000, 'x', 'ws://h')).rejects.toThrow('real');
    await expect(withDeadline(never, 30, 'the thing', 'ws://admin:tok_secret_123@h/ws')).rejects.toThrow(/did not answer the thing within \d+s/);
    const error = await withDeadline(never, 30, 'x', 'ws://admin:tok_secret_123@h/ws').catch(e => e);
    expect(error).toBeInstanceOf(DaemonTimeoutError);
    expect(error.message).not.toContain('tok_secret_123');
  });

  test('every adopt call (all eleven) on a connected daemon that goes silent is bounded', async () => {
    const handle = { timeline: { refetch: never }, setMetadata: never, reload: never, send: never, archive: never };
    const silent = {
      hosts: { list: never },
      providers: { listAvailable: never },
      agents: { list: never, ref: () => handle },
      workspaces: { ref: () => handle },
      config: new Proxy({}, { get: () => never }),
      dispose: never,
    } as never;
    const daemon = { importAgent: never, deleteAgent: never, close: never };
    const paseo = adoptPaseoOver(daemon, silent, 'ws://h/ws', () => 40);
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['serverId', () => paseo.serverId()],
      ['ensureProvider', () => paseo.ensureProvider()],
      ['findBySession', () => paseo.findBySession('ses_a')],
      ['get', () => paseo.get('ag')],
      ['importSession', () => paseo.importSession({ sessionId: 'ses_a', cwd: '/x', labels: {} })],
      ['timelineSeq', () => paseo.timelineSeq('ag')],
      ['setMetadata', () => paseo.setMetadata('ag', {})],
      ['setWorkspaceMetadata', () => paseo.setWorkspaceMetadata('w', {})],
      ['reload', () => paseo.reload('ag')],
      ['send', () => paseo.send('ag', 'x')],
      ['archive', () => paseo.archive('ag')],
    ];
    const started = Date.now();
    for (const [name, call] of calls) await expect(call(), name).rejects.toBeInstanceOf(DaemonTimeoutError);
    await paseo.close();
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15000);

  test('team end on a daemon that never answers fails at its limit', async () => {
    await expect(endTeamOver({ invokePluginRpc: never }, 'p', 'ws://h/ws', 40)).rejects.toThrow(/did not answer the team end/);
  });

  test('limits are per kind, overridable, and never unbounded', () => {
    expect(callTimeoutMs('call', {})).toBe(20000);
    expect(callTimeoutMs('import', {})).toBeGreaterThan(callTimeoutMs('call', {}));
    expect(callTimeoutMs('end', { AGENT_TEAMS_CALL_TIMEOUT_MS: '1000' })).toBe(15000);
    for (const kind of ['call', 'import', 'start', 'end'] as const) expect(Number.isFinite(callTimeoutMs(kind, { AGENT_TEAMS_CALL_TIMEOUT_MS: 'x' }))).toBe(true);
  });
});
