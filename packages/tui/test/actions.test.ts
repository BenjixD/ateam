import { describe, expect, it } from 'vitest';
import { DEFAULT_ITERM_CLI, focusPane, openMemberPane, openPr, paneFailure, paneToast, plainReason, runCli, type Exec } from '../src/actions';

const recorder = (fail?: (file: string, args: string[]) => Error | undefined) => {
  const calls: [string, string[]][] = [];
  const run: Exec = async (file, args) => {
    calls.push([file, args]);
    const error = fail?.(file, args);
    if (error) throw error;
    return '';
  };
  return { run, calls };
};

describe('open PR', () => {
  it('opens a GitHub PR url in the browser', async () => {
    const { run, calls } = recorder();
    await openPr('https://github.com/o/r/pull/46', run);
    expect(calls).toEqual([['open', ['https://github.com/o/r/pull/46']]]);
  });
  it('refuses anything that is not a GitHub PR url', async () => {
    const { run, calls } = recorder();
    await expect(openPr('file:///etc/passwd', run)).rejects.toThrow('not a GitHub PR url');
    await expect(openPr('https://github.com/o/r/pull/46; rm -rf /', run)).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('focus pane', () => {
  it('runs the configured iterm-mcp CLI: pane focus <id> --json', async () => {
    const { run, calls } = recorder();
    await focusPane('AB-12', '/cli/index.js', run);
    expect(calls).toEqual([['node', ['/cli/index.js', 'pane', 'focus', 'AB-12', '--json']]]);
  });
  it('defaults to the iterm-mcp build on this machine', async () => {
    const { run, calls } = recorder();
    await focusPane('AB-12', undefined, run);
    expect(calls[0]).toEqual(['node', [DEFAULT_ITERM_CLI, 'pane', 'focus', 'AB-12', '--json']]);
  });
  it('falls back to iterm-mcp on PATH when the configured CLI is not there', async () => {
    const { run, calls } = recorder(file => (file === 'node' ? new Error("Cannot find module '/cli/index.js'") : undefined));
    await focusPane('AB-12', '/cli/index.js', run);
    expect(calls.map(([file]) => file)).toEqual(['node', 'iterm-mcp']);
    expect(calls[1][1]).toEqual(['pane', 'focus', 'AB-12', '--json']);
  });
  it('falls back to osascript when neither CLI knows pane focus', async () => {
    const { run, calls } = recorder(file => (file === 'osascript' ? undefined : new Error('Usage: iterm-mcp pane ...')));
    await focusPane('AB-12', '/cli/index.js', run);
    expect(calls.map(([file]) => file)).toEqual(['node', 'iterm-mcp', 'osascript']);
    expect(calls[2][1][1]).toContain('"AB-12"');
  });
  it('reports a pane that is not open instead of trying again', async () => {
    const { run, calls } = recorder(() => new Error('iterm-mcp: iTerm session not found: AB-12'));
    await expect(focusPane('AB-12', '/cli/index.js', run)).rejects.toThrow('not found');
    expect(calls).toHaveLength(1);
  });
  it('accepts a real-format id (w0t0p0:UUID) and asks the CLI for the bare uuid', async () => {
    const { run, calls } = recorder();
    await focusPane('w0t0p0:00000001-0002-0003-0004-000000000005', '/cli/index.js', run);
    expect(calls).toEqual([['node', ['/cli/index.js', 'pane', 'focus', '00000001-0002-0003-0004-000000000005', '--json']]]);
  });
  it('keeps an id with a colon intact in the osascript fallback', async () => {
    const { run, calls } = recorder(file => (file === 'osascript' ? undefined : new Error('Usage')));
    await focusPane('AB:12', '/cli/index.js', run);
    expect(calls[2][1][1]).toContain('"AB:12"');
  });
  it('refuses an id that is not an iTerm session id', async () => {
    const { run, calls } = recorder();
    await expect(focusPane('x" & do shell script "y', '/cli/index.js', run)).rejects.toThrow('not an iTerm session id');
    expect(calls).toEqual([]);
  });
});

describe('a click on a member row (openMemberPane)', () => {
  const opts = (run: Exec) => ({ itermCli: '/cli/index.js', run });

  it('a member whose pane is open is brought to the front, and the plugin is not asked', async () => {
    const { run, calls } = recorder();
    expect(await openMemberPane('t1', 'coder', 'AB-12', opts(run))).toEqual({ opened: false, readOnly: false });
    expect(calls).toEqual([['node', ['/cli/index.js', 'pane', 'focus', 'AB-12', '--json']]]);
  });

  it('a member with no pane (idle, running, closed or retired alike) is opened through `agent-teams team pane <team> <member>`', async () => {
    const { run, calls } = recorder();
    const shown = await openMemberPane('t1', 'coder', undefined, { ...opts(run), run: async (file, args) => { await run(file, args); return '{"paneId":"P","opened":true,"readOnly":false}\n'; } });
    expect(shown).toEqual({ opened: true, readOnly: false });
    expect(calls).toEqual([['ateam', ['team', 'pane', 't1', 'coder', '--json']]]);
  });

  it('a pane the snapshot names but iTerm no longer has is opened again', async () => {
    const { run, calls } = recorder();
    const shown = await openMemberPane('t1', 'coder', 'AB-12', { ...opts(run), run: async (file, args) => {
      await run(file, args);
      if (file === 'node') throw new Error('iterm-mcp: iTerm session not found: AB-12');
      return '{"paneId":"P2","opened":true,"readOnly":true}';
    } });
    expect(shown).toEqual({ opened: true, readOnly: true });
    expect(calls.map(([file, args]) => [file, args[0]])).toEqual([['node', '/cli/index.js'], ['ateam', 'team']]);
  });

  it('a failure of the plugin (iTerm not running, a planned member with no session) is thrown for the toast', async () => {
    await expect(openMemberPane('t1', 'coder', undefined, opts(async () => { throw new Error('iTerm is not reachable'); }))).rejects.toThrow('iTerm is not reachable');
  });

  it('an error other than "not found" while focusing is not turned into a second pane', async () => {
    const { run, calls } = recorder(() => new Error('iTerm is not running'));
    await expect(openMemberPane('t1', 'coder', 'AB-12', opts(run))).rejects.toThrow();
    expect(calls.every(([file]) => file !== 'ateam')).toBe(true);
  });
});

describe('what the user sees after a click on a member', () => {
  const NOTE = 'reviewer runs on mac-mini: this pane is a read-only snapshot of its last turns; follow it live in Paseo on mac-mini.';
  const plugin = (reply: string) => ({ run: (async () => reply) as Exec });

  it('a member on another host: the plugin opens a snapshot pane and its note is what the user is told', async () => {
    const shown = await openMemberPane('t1', 'reviewer', undefined, plugin(`{"paneId":"P","opened":true,"readOnly":true,"note":${JSON.stringify(NOTE)}}\n`));
    expect(shown).toEqual({ opened: true, readOnly: true, note: NOTE });
    expect(paneToast('reviewer', shown)).toBe(NOTE);
  });

  it('a closed member is told so; a live pane says nothing', () => {
    expect(paneToast('coder', { opened: true, readOnly: true })).toBe('coder is closed: showing its last session, read only');
    expect(paneToast('coder', { opened: true, readOnly: false })).toBeUndefined();
    expect(paneToast('coder', { opened: false, readOnly: false })).toBeUndefined();
  });

  it("when nothing can be opened, the user reads the plugin's one-line reason, never \"has no pane\"", async () => {
    const reason = 'reviewer runs on mac-mini, which did not answer (timed out): follow it in Paseo on mac-mini.';
    const failing = await openMemberPane('t1', 'reviewer', undefined, { run: async () => { throw new Error(reason); } }).catch(error => error);
    const message = paneFailure('reviewer', failing);
    expect(message).toBe(`Could not open reviewer's pane: ${reason}`);
    expect(message).not.toMatch(/has no pane/i);
    expect(message).not.toContain('\n');
  });
});

describe('a failure never reaches the user raw', () => {
  it('strips the daemon RPC wrapper', () => {
    const raw = 'agent-teams: Request failed: communicator is a claude member: only opencode sessions have a pane. requestType=plugin.rpc.invoke.request code=handler_error';
    expect(plainReason(raw)).toBe('communicator is a claude member: only opencode sessions have a pane');
    expect(paneFailure('communicator', new Error(raw))).toBe("Could not open communicator's pane: communicator is a claude member: only opencode sessions have a pane.");
  });

  it("takes the last line of a shell failure and drops the echoed command", () => {
    const raw = 'Command failed: agent-teams team pane t1 coder --json\nagent-teams: Request failed: coder runs on mac-mini, which did not answer (timed out): follow it in Paseo on mac-mini. requestType=plugin.rpc.invoke.request code=handler_error\n';
    expect(paneFailure('coder', new Error(raw))).toBe("Could not open coder's pane: coder runs on mac-mini, which did not answer (timed out): follow it in Paseo on mac-mini.");
  });

  it('says what to do when the CLI is missing or gave no reason', () => {
    expect(paneFailure('coder', new Error('spawn agent-teams ENOENT'))).toMatch(/the `ateam` command was not found: install it/);
    expect(paneFailure('coder', new Error('spawn ateam ENOENT'))).toMatch(/the `ateam` command was not found: install it/);
    expect(paneFailure('coder', new Error('Command failed: agent-teams team pane t1 coder --json\n'))).toMatch(/run `ateam team pane <team> <member>` in a terminal/);
    expect(paneFailure('coder', 'plain string')).toBe("Could not open coder's pane: plain string.");
  });

  it('never shows requestType, code= or "Request failed" for any of them', () => {
    for (const raw of ['agent-teams: Request failed: x. requestType=plugin.rpc.invoke.request code=handler_error', 'Request failed: y code=timeout', 'Command failed: z\nrequestType=a code=b']) {
      expect(paneFailure('m', new Error(raw))).not.toMatch(/requestType|code=|Request failed|Command failed/);
    }
  });
});

describe('the plugin\'s command: ateam, with agent-teams as the fallback (G22 C1)', () => {
  const missing = (name: string) => new Error(`spawn ${name} ENOENT`);

  it('runs ateam when it is installed', async () => {
    const { run, calls } = recorder();
    await runCli(run, undefined, ['team', 'pane', 't1']);
    expect(calls).toEqual([['ateam', ['team', 'pane', 't1']]]);
  });

  it('falls back to agent-teams when ateam is not installed', async () => {
    const { run, calls } = recorder(file => (file === 'ateam' ? missing('ateam') : undefined));
    await runCli(run, undefined, ['team', 'pane', 't1']);
    expect(calls).toEqual([['ateam', ['team', 'pane', 't1']], ['agent-teams', ['team', 'pane', 't1']]]);
  });

  it('a failure of the command itself is not tried again under the other name', async () => {
    const { run, calls } = recorder(() => new Error('no adopted team'));
    await expect(runCli(run, undefined, ['team', 'pane', 't1'])).rejects.toThrow('no adopted team');
    expect(calls).toHaveLength(1);
  });

  it('neither installed: the error of the alias is shown', async () => {
    const { run } = recorder(file => missing(file));
    await expect(runCli(run, undefined, ['x'])).rejects.toThrow('spawn agent-teams ENOENT');
  });

  it('a command named by the caller is run as it is, with no fallback', async () => {
    const { run, calls } = recorder(file => missing(file));
    await expect(runCli(run, '/bin/at', ['x'])).rejects.toThrow('ENOENT');
    expect(calls).toEqual([['/bin/at', ['x']]]);
  });

  it('openMemberPane in the same way: only agent-teams installed still opens the pane', async () => {
    const { run, calls } = recorder(file => (file === 'ateam' ? missing('ateam') : undefined));
    await openMemberPane('t1', 'coder', undefined, { run });
    expect(calls.map(([file]) => file)).toEqual(['ateam', 'agent-teams']);
  });
});
