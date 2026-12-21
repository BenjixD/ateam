// Signing a service in from the orchestrator (G10, C4): the sign-in is started once, its link is given, and the answer waits for the server to be connected.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { mcpAuthTool, McpSignIn, parseMcpList, type AuthRun, type McpCli, type McpServerStatus } from '../../server/team/mcpSignIn';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

/** A fake `opencode`: `slack` needs sign-in until `connectAfter` list calls have passed; its auth run prints a link. */
function fakeCli(options: { connectAfter?: number; exit?: number; link?: string | null; servers?: McpServerStatus[]; byCwd?: (cwd: string | undefined) => McpServerStatus[] } = {}) {
  const state = { lists: 0, auths: [] as string[], cwds: [] as Array<string | undefined>, listCwds: [] as Array<string | undefined>, opened: [] as string[], stopped: 0 };
  let exit: (code: number) => void = () => {};
  const cli: McpCli = {
    async list(cwd) {
      state.lists++;
      state.listCwds.push(cwd);
      if (options.byCwd) return options.byCwd(cwd);
      const connected = options.connectAfter !== undefined && state.lists > options.connectAfter;
      return options.servers ?? [
        { name: 'slack', status: connected ? 'connected' : 'needs authentication', connected },
        { name: 'atlassian', status: 'connected', connected: true },
        { name: 'iterm-mcp', status: 'connected', connected: true },
      ];
    },
    startAuth(server, cwd) {
      state.auths.push(server);
      state.cwds.push(cwd);
      const exited = new Promise<number | null>(resolve => { exit = resolve; });
      if (options.exit !== undefined) exit(options.exit);
      const run: AuthRun = { output: () => (options.link === null ? 'Starting…' : `Open this URL to sign in: ${options.link ?? 'https://slack.com/oauth/x?state=1'}\nWaiting for the callback`), exited, stop: () => { state.stopped++; } };
      return run;
    },
    async open(url) { state.opened.push(url); },
  };
  return { cli, state };
}

const signIn = (cli: McpCli) => new McpSignIn({ cli, sleep: async () => {}, pollMs: 1000 });

describe('opencode mcp list', () => {
  test('is read per server, connected or not', () => {
    expect(parseMcpList('\u001b[32m✓\u001b[0m atlassian  connected\n✗ slack  needs authentication\n● gdrive  failed: x\n')).toEqual([
      { name: 'atlassian', status: 'connected', connected: true },
      { name: 'slack', status: 'needs authentication', connected: false },
      { name: 'gdrive', status: 'failed: x', connected: false },
    ]);
  });
});

describe('signing a service in', () => {
  test('a connected service starts nothing', async () => {
    const { cli, state } = fakeCli({ connectAfter: 0 });
    expect(await signIn(cli).signIn('slack')).toMatchObject({ state: 'connected', server: 'slack' });
    expect(state.auths).toEqual([]);
  });

  test('starts opencode mcp auth for the server, gives the link, and waits until it is connected', async () => {
    const { cli, state } = fakeCli({ connectAfter: 3 });
    const result = await signIn(cli).signIn('slack', { open: true });
    expect(state.auths).toEqual(['slack']);
    expect(result).toMatchObject({ state: 'connected', link: 'https://slack.com/oauth/x?state=1', server: 'slack' });
    expect(state.opened).toEqual(['https://slack.com/oauth/x?state=1']);
    expect(state.stopped).toBe(1);
  });

  test('the link is not opened unless asked', async () => {
    const { cli, state } = fakeCli({ connectAfter: 1 });
    await signIn(cli).signIn('slack');
    expect(state.opened).toEqual([]);
  });

  test('a wait that runs out gives the link, and the next call joins the same run', async () => {
    const { cli, state } = fakeCli({ connectAfter: 12 });
    const flow = signIn(cli);
    const first = await flow.signIn('slack', { waitMs: 3000 });
    expect(first).toMatchObject({ state: 'waiting', link: 'https://slack.com/oauth/x?state=1' });
    expect(first.note).toContain('team_mcp_auth');
    expect(await flow.signIn('slack', { waitMs: 30_000 })).toMatchObject({ state: 'connected' });
    expect(state.auths).toEqual(['slack']);
  });

  test('without a link yet it says so', async () => {
    const { cli } = fakeCli({ link: null });
    const result = await signIn(cli).signIn('slack', { waitMs: 1000 });
    expect(result).toMatchObject({ state: 'waiting' });
    expect(result.link).toBeUndefined();
  });

  test('a sign-in that ends with an error is failed, with what it printed', async () => {
    const { cli } = fakeCli({ exit: 1 });
    const result = await signIn(cli).signIn('slack');
    expect(result.state).toBe('failed');
    expect(result.note).toContain('ended with code 1');
  });

  test('a failure does not repeat what the sign-in printed: it can hold the link', async () => {
    const { cli } = fakeCli({ exit: 1, link: 'https://slack.com/oauth/x?state=SECRET9' });
    const result = await signIn(cli).signIn('slack', { cwd: '/repo' });
    expect(JSON.stringify(result)).not.toContain('SECRET9');
    expect(result.note).toContain('/repo');
  });

  test('the server is found, and the wait polls, in the project directory it signs in for', async () => {
    const only = (cwd: string | undefined, connected = false): McpServerStatus[] => (cwd === '/repo' ? [{ name: 'slack', status: connected ? 'connected' : 'needs authentication', connected }] : [{ name: 'slack', status: 'connected', connected: true }]);
    let lists = 0;
    const { cli, state } = fakeCli({ byCwd: cwd => only(cwd, cwd === '/repo' && ++lists > 3) });
    expect(await signIn(cli).signIn('slack', { cwd: '/repo' })).toMatchObject({ state: 'connected' });
    expect(state.auths).toEqual(['slack']);
    expect(state.listCwds.every(c => c === '/repo')).toBe(true);
    const other = fakeCli({ byCwd: cwd => only(cwd) });
    expect(await signIn(other.cli).signIn('slack', { cwd: '/elsewhere' })).toMatchObject({ state: 'connected', note: expect.stringContaining('nothing to sign in') });
    expect(other.state.auths).toEqual([]);
  });

  test('a service no server belongs to is an error naming what is configured', async () => {
    const { cli } = fakeCli();
    await expect(signIn(cli).signIn('linear')).rejects.toThrow('slack, atlassian, iterm-mcp');
  });

  test('only a configured server is ever started: the service name is not run', async () => {
    const { cli, state } = fakeCli();
    await expect(signIn(cli).signIn('slack; rm -rf x')).rejects.toThrow();
    expect(state.auths).toEqual([]);
  });
});

describe('team_mcp_auth', () => {
  let h: Harness;
  beforeEach(() => { h = harness(['comm']); });
  afterEach(() => h.cleanup());

  const granted = () => h.store.update('guess', team => { team.readGrants = [{ label: 'comm', agentId: 'a-comm', service: 'slack', grantedAt: 'now', anchor: 'm-yes' }]; });
  const run = (cli: McpCli, input: Record<string, unknown>, as = 'a-orchestrator') => {
    const t = mcpAuthTool(h.store, signIn(cli));
    const context: AgentToolContext = { agent: hookAgent({ id: as, metadata: { team: { id: 'Guess', label: as === 'a-orchestrator' ? 'orchestrator' : as.slice(2) } } }), paseo: h.paseo.api, signal: new AbortController().signal };
    return t.execute(t.input.parse(input), context);
  };

  test('signs a granted service in, in the team\'s project directory, and answers with the state', async () => {
    granted();
    const { cli, state } = fakeCli({ connectAfter: 2 });
    expect(JSON.parse((await run(cli, { service: 'slack' })).text!)).toMatchObject({ state: 'connected', service: 'slack' });
    expect(state.cwds).toEqual(['/repo']);
  });

  test('starts nothing before the user let a member read the service (C4: only after the user\'s yes)', async () => {
    const { cli, state } = fakeCli();
    const refused = await run(cli, { service: 'slack' });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Nothing was started') });
    granted();
    expect(await run(cli, { service: 'atlassian' })).toMatchObject({ isError: true });
    expect(state.auths).toEqual([]);
  });

  test('tells the member that waits to carry on once the service is connected, and not before', async () => {
    granted();
    const { cli } = fakeCli({ connectAfter: 3 });
    const done = JSON.parse((await run(cli, { service: 'slack', member: 'comm' })).text!);
    expect(done).toMatchObject({ state: 'connected', told: 'comm' });
    expect(h.paseo.sends.filter(s => s.agentId === 'a-comm').map(s => s.text)).toEqual([expect.stringMatching(/^\[team signin\] Slack is signed in/)]);
    h.paseo.sends.length = 0;
    const slow = fakeCli({ connectAfter: 99 });
    expect(JSON.parse((await run(slow.cli, { service: 'slack', member: 'comm', waitSeconds: 2 })).text!)).toMatchObject({ state: 'waiting' });
    expect(h.paseo.sends).toEqual([]);
    expect(await run(slow.cli, { service: 'slack', member: 'nobody', waitSeconds: 0 })).toMatchObject({ isError: true });
  });

  test('the link and nothing of the sign-in is written to the team files', async () => {
    granted();
    const { cli } = fakeCli({ connectAfter: 2, link: 'https://slack.com/oauth/x?state=SECRET123' });
    await run(cli, { service: 'slack' });
    expect(JSON.stringify(h.team())).not.toContain('SECRET123');
    expect(JSON.stringify(h.team())).not.toMatch(/token|secret/i);
  });

  test('signIn false only reports the state, before any grant too', async () => {
    const { cli, state } = fakeCli();
    expect(JSON.parse((await run(cli, { service: 'Slack', signIn: false })).text!)).toEqual({ service: 'slack', server: 'slack', state: 'not connected', status: 'needs authentication' });
    expect(state.auths).toEqual([]);
  });

  test('a grant of the member opens the sign-in after its agent was replaced', async () => {
    h.store.update('guess', team => { team.readGrants = [{ label: 'comm', agentId: 'a-old', service: 'slack', grantedAt: 'now', anchor: 'm-yes' }]; });
    const { cli } = fakeCli();
    expect(JSON.parse((await run(cli, { service: 'slack' })).text!)).toMatchObject({ service: 'slack', state: 'waiting' });
  });

  test('F566: where a communicator reads without the user, the sign-in needs no grant; manual, another service and a service the charter leaves out still do', async () => {
    const withCharter = (approval: 'supervised' | 'manual', externalTools = ['slack', 'atlassian']) => h.store.update('guess', team => { team.charter = { ...charter([member('comm', { kind: 'communicator' as const })]), approval, externalTools }; });
    const refuses = async (service: string) => {
      const fake = fakeCli();
      expect(await run(fake.cli, { service })).toMatchObject({ isError: true, text: expect.stringContaining('Nothing was started') });
      expect(fake.state.auths).toEqual([]);
    };
    withCharter('manual');
    await refuses('slack');
    withCharter('supervised');
    await refuses('iterm-mcp');
    withCharter('supervised', ['atlassian']);
    await refuses('slack');
    withCharter('supervised');
    expect(JSON.parse((await run(fakeCli().cli, { service: 'slack' })).text!)).toMatchObject({ service: 'slack', state: 'waiting' });
  });

  test('only the orchestrator calls it', async () => {
    granted();
    const { cli, state } = fakeCli();
    for (const as of ['a-comm', 'a-nobody']) expect(await run(cli, { service: 'slack' }, as)).toEqual({ isError: true, text: 'Only the orchestrator can call team_mcp_auth.' });
    expect(state.auths).toEqual([]);
  });
});
