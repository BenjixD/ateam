import { createServer } from 'node:net';
import { describe, expect, test } from 'vitest';
import { connectDaemonClient, connectTimeoutMs, connectWithin, DaemonUnreachableError } from '../../server/adopt/connect';
import { connectPaseo } from '../../server/adopt/paseo';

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
    await expect(connectDaemonClient(url, undefined, 5000)).rejects.toThrow(/cannot reach the Paseo daemon at ws:\/\/127\.0\.0\.1:\d+\/ws.*Start Paseo/);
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
