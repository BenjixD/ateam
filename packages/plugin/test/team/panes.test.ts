// A member's pane opens only when the user clicks the member in the sidebar (`show`): opened, or brought to the front when it is open
// already, for a running, idle, closed or retired member. Nothing else opens one: not a heal, a resume, a replace or a restart.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Health } from '../../server/team/health';
import { describePane } from '../../server/team/paneClient';
import { followCommand, openPaneRpc, Panes } from '../../server/team/panes';
import { remoteTranscript } from '../../server/team/remote';
import { paneCommand, WindowManager } from '../../server/team/windows';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let live: Set<string> | undefined;
let opened: Array<{ agentId: string; group: string; title: string; cwd: string; readOnly?: boolean }>;
let focused: string[];
let panes: Panes;

const windows = {
  list: async () => live,
  focus: async (id: string) => { focused.push(id); },
  open: async (_paseo: unknown, request: { agentId: string; group: string; title: string; cwd: string; readOnly?: boolean }) => {
    opened.push(request);
    const id = `pane-${opened.length}`;
    live?.add(id);
    return id;
  },
};
const entry = (label = 'coder') => h.store.get('guess')!.members.find(m => m.label === label)!;
const recorded = (label = 'coder') => entry(label).paneSessionId;
const forget = (label: string) => h.store.update('guess', team => {
  delete team.members.find(m => m.label === label)!.paneSessionId;
  delete team.charter?.members.find(m => m.label === label)?.paneSessionId;
});
const show = (label = 'coder') => panes.show(h.paseo.api, h.team(), label);

beforeEach(() => {
  h = harness(['coder', 'reviewer'], [member('coder', { state: 'active' }), member('reviewer', { state: 'active' })]);
  h.paseo.addAgent('a-orchestrator');
  h.paseo.addAgent('a-coder').cwd = '/agent/cwd';
  h.paseo.addAgent('a-reviewer');
  // adopted by default (the usual team); the spawned-orchestrator tests take the adoption away
  h.store.update('guess', team => { team.orchestrator = { sessionId: 'ses_user', agentId: 'a-orchestrator', serverId: 'srv_1', adoptedAt: 'now' }; });
  live = new Set();
  opened = [];
  focused = [];
  panes = new Panes({ store: h.store, windows: windows as never, exists: () => true });
});
afterEach(() => h?.cleanup());

describe('a click on a member (show)', () => {
  test('a member with no pane gets one, recorded on the roster and in the agent\'s metadata', async () => {
    expect(await show()).toEqual({ paneId: 'pane-1', opened: true, readOnly: false });
    expect(opened).toEqual([{ agentId: 'a-coder', group: 'guess', title: 'coder', cwd: '/agent/cwd' }]);
    expect(recorded()).toBe('pane-1');
    expect(h.paseo.agents.get('a-coder')!.metadata).toMatchObject({ team: { paneSessionId: 'pane-1' } });
  });

  test('a running, an idle and an erroring member all open', async () => {
    for (const status of ['running', 'idle', 'error']) {
      h.paseo.agents.get('a-reviewer')!.status = status as never;
      forget('reviewer');
      expect(await show('reviewer')).toMatchObject({ opened: true, readOnly: false });
    }
  });

  test('the worktree is where the pane opens, before the agent\'s directory and the team\'s; one that is gone falls back to the team\'s', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.worktree = { path: '/wt/coder', branch: 'b', repo: '/repo' }; });
    await show();
    expect(opened[0].cwd).toBe('/wt/coder');
    await show('reviewer');
    expect(opened[1].cwd).toBe(h.team().directory);
    panes = new Panes({ store: h.store, windows: windows as never, exists: () => false });
    forget('coder');
    await show();
    expect(opened[2].cwd).toBe(h.team().directory);
  });

  test('a recorded pane that pane list shows is brought to the front, not opened again', async () => {
    live = new Set(['pane-old']);
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-old'; });
    expect(await show()).toEqual({ paneId: 'pane-old', opened: false, readOnly: false });
    expect(focused).toEqual(['pane-old']);
    expect(opened).toEqual([]);
  });

  test('a recorded pane that pane list does not show is stale: a new one is opened and recorded', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-gone'; });
    expect(await show()).toEqual({ paneId: 'pane-1', opened: true, readOnly: false });
    expect(recorded()).toBe('pane-1');
    expect(focused).toEqual([]);
  });

  test('a second click focuses the pane the first one opened', async () => {
    await show();
    expect(await show()).toEqual({ paneId: 'pane-1', opened: false, readOnly: false });
    expect(focused).toEqual(['pane-1']);
    expect(opened).toHaveLength(1);
  });

  test('when iTerm cannot be reached the click says so and opens nothing', async () => {
    live = undefined;
    await expect(show()).rejects.toThrow('iTerm is not reachable');
    expect(opened).toEqual([]);
  });

  test('two clicks at once open one pane', async () => {
    const [a, b] = await Promise.all([show(), show()]);
    expect(opened).toHaveLength(1);
    expect(a).toEqual(b);
  });

  test('a pane that cannot be opened is an error with the reason', async () => {
    panes = new Panes({ store: h.store, windows: { ...windows, open: async () => { throw new Error('iTerm is not running'); } } as never });
    await expect(show()).rejects.toThrow('iTerm is not running');
    await expect(Promise.resolve().then(() => panes.show(h.paseo.api, h.team(), 'ghost'))).rejects.toThrow('not a member');
  });

  test('a remote member (nothing to show it with) and an adopted orchestrator say why, in one line', async () => {
    h.store.update('guess', team => {
      Object.assign(team.members.find(m => m.label === 'reviewer')!, { host: 'mac-mini', serverId: 'srv_remote' });
    });
    await expect(show('reviewer')).rejects.toThrow(/runs on mac-mini, another Paseo host: its session cannot be opened from this machine, follow it in Paseo on mac-mini\./);
    await expect(show('orchestrator')).rejects.toThrow('your own session');
    expect(opened).toEqual([]);
  });

  test('a spawned orchestrator opens like any member', async () => {
    h.store.update('guess', team => { delete team.orchestrator; });
    expect(await show('orchestrator')).toMatchObject({ opened: true });
  });
});

describe('a click on a closed or retired member: its last session, read only, never restarted', () => {
  test('a closed agent opens a read-only pane and is neither reloaded nor unarchived nor sent anything', async () => {
    const agent = h.paseo.agents.get('a-coder')!;
    agent.status = 'closed';
    expect(await show()).toEqual({ paneId: 'pane-1', opened: true, readOnly: true });
    expect(opened[0]).toMatchObject({ agentId: 'a-coder', readOnly: true });
    expect(agent.status).toBe('closed');
    expect(agent.setMetadataCalls).toEqual([]);
  });

  test('an archived agent too', async () => {
    h.paseo.agents.get('a-reviewer')!.archivedAt = 'then';
    expect(await show('reviewer')).toMatchObject({ readOnly: true });
  });

  test('a retired member (off the roster, its agent in the charter\'s resume) opens read only, and a second click focuses it', async () => {
    h.store.update('guess', team => {
      team.members = team.members.filter(m => m.label !== 'coder');
      const planned = team.charter!.members.find(m => m.label === 'coder')!;
      planned.state = 'retired';
      planned.resume = { serverId: 'srv_1', agentId: 'a-coder', retiredAt: 'then' };
    });
    expect(await show()).toEqual({ paneId: 'pane-1', opened: true, readOnly: true });
    expect(h.store.get('guess')!.charter!.members.find(m => m.label === 'coder')!.paneSessionId).toBe('pane-1');
    expect(await show()).toEqual({ paneId: 'pane-1', opened: false, readOnly: false });
    expect(focused).toEqual(['pane-1']);
  });

  test('a planned member that was never started has no session to show', async () => {
    h.store.update('guess', team => { team.members = team.members.filter(m => m.label !== 'coder'); });
    await expect(show()).rejects.toThrow('there is no session to show');
  });
});

describe('the command a pane runs', () => {
  test('a live member: opencode on its session; a closed one: its transcript in a pager, with the session id as an argument, never opencode itself', () => {
    expect(paneCommand('ses_1')).toEqual(['opencode', '--session', 'ses_1']);
    const [sh, flag, script, zero, id, formatter] = paneCommand('ses_1', true);
    expect([sh, flag, zero, id]).toEqual(['sh', '-c', 'sh', 'ses_1']);
    expect(script).toBe('opencode session export "$1" | node -e "$2" | less -R');
    expect(formatter).toContain('console.log');
  });

  test('the transcript formatter prints what the user said and the agent answered, and leaves reasoning out', () => {
    const exported = JSON.stringify({ info: { title: 'T' }, messages: [
      { type: 'user', text: 'do it' },
      { type: 'assistant', content: [{ type: 'reasoning', text: 'secret thoughts' }, { type: 'text', text: 'done' }, { type: 'tool', name: 'bash' }] },
    ] });
    const out = execFileSync('node', ['-e', paneCommand('x', true)[5]], { input: exported, encoding: 'utf8' });
    expect(out).toContain('# T (read only');
    expect(out).toContain('## user\ndo it');
    expect(out).toContain('## assistant\ndone\n[tool: bash]');
    expect(out).not.toContain('secret thoughts');
  });

  test('WindowManager.open runs the read-only command, and focus runs pane focus', async () => {
    const calls: string[][] = [];
    const manager = new WindowManager({ run: async args => { calls.push(args); return 'P1\n'; }, poll: { attempts: 1, intervalMs: 0 }, sleep: async () => {} });
    await manager.open(h.paseo.api, { agentId: 'a-coder', group: 'guess', title: 'coder', cwd: '/x', readOnly: true });
    expect(calls[0].slice(0, 9)).toEqual(['pane', 'open', '--group', 'guess', '--title', 'coder', '--cwd', '/x', '--']);
    expect(calls[0][9]).toBe('sh');
    await manager.focus('P1');
    expect(calls[1]).toEqual(['pane', 'focus', 'P1']);
  });

  test('WindowManager.openFile opens a pane that pages the file, and returns its id', async () => {
    const calls: string[][] = [];
    const manager = new WindowManager({ run: async args => { calls.push(args); return 'P9\n'; } });
    expect(await manager.openFile({ group: 'guess', title: 'reviewer', cwd: '/x', file: '/t/reviewer.txt' })).toBe('P9');
    expect(calls[0]).toEqual(['pane', 'open', '--group', 'guess', '--title', 'reviewer', '--cwd', '/x', '--', 'sh', '-c', 'less -R "$1"', 'sh', '/t/reviewer.txt']);
    const silent = new WindowManager({ run: async () => '' });
    await expect(silent.openFile({ group: 'g', title: 't', cwd: '/x', file: '/f' })).rejects.toThrow('no pane id');
  });
});

describe('the spawned orchestrator, through the real WindowManager', () => {
  const real = (calls: string[][]) => new Panes({
    store: h.store, exists: () => true,
    windows: new WindowManager({
      run: async args => { calls.push(args); return args[1] === 'list' ? JSON.stringify([{ sessionId: 'P-live' }]) : 'P1\n'; },
      poll: { attempts: 1, intervalMs: 0 }, sleep: async () => {},
    }),
  });

  test('a click opens it with --spawn, which the real manager needs to open a pane titled orchestrator', async () => {
    h.store.update('guess', team => { delete team.orchestrator; });
    h.paseo.agents.get('a-orchestrator')!.cwd = '/repo';
    const calls: string[][] = [];
    expect(await real(calls).show(h.paseo.api, h.team(), 'orchestrator')).toMatchObject({ paneId: 'P1', opened: true, readOnly: false });
    const open = calls.find(args => args[1] === 'open')!;
    expect(open).toEqual(expect.arrayContaining(['--title', 'orchestrator', '--spawn']));
    expect(open.slice(open.indexOf('--') + 1)).toEqual(['opencode', '--session', expect.any(String)]);
  });

  test('after the user closed that pane, a second click opens it again', async () => {
    h.store.update('guess', team => { delete team.orchestrator; team.members.find(m => m.label === 'orchestrator')!.paneSessionId = 'P-closed'; });
    const calls: string[][] = [];
    expect(await real(calls).show(h.paseo.api, h.team(), 'orchestrator')).toMatchObject({ paneId: 'P1', opened: true });
  });

  test('an adopted orchestrator is still refused, and nothing is run to open it', async () => {
    const calls: string[][] = [];
    await expect(real(calls).show(h.paseo.api, h.team(), 'orchestrator')).rejects.toThrow('your own session');
    expect(calls.filter(args => args[1] === 'open')).toEqual([]);
  });
});

describe('pane list', () => {
  test('the window manager reads the session ids, and says nothing when the CLI fails or prints something else', async () => {
    const run = async (args: string[]) => { expect(args).toEqual(['pane', 'list', '--json']); return JSON.stringify([{ sessionId: 'a', name: 'x' }, { sessionId: 'b' }, { nope: 1 }]); };
    expect(await new WindowManager({ run }).list()).toEqual(new Set(['a', 'b']));
    expect(await new WindowManager({ run: async () => { throw new Error('no iterm'); } }).list()).toBeUndefined();
    expect(await new WindowManager({ run: async () => 'not json' }).list()).toBeUndefined();
    expect(await new WindowManager({ run: async () => '{}' }).list()).toBeUndefined();
  });
});

describe('nothing else opens a pane', () => {
  test('a reload that healed a dead agent opens none, and says nothing about one', async () => {
    const health = new Health({
      store: h.store, tasks: h.service, windows: windows as never, panes,
      launch: async () => { throw new Error('no launch'); },
      sleep: async () => {}, aliveWithinMs: 3000, pickupWithinMs: 3000,
    });
    const coder = () => h.paseo.agents.get('a-coder')!;
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-gone'; });
    coder().status = 'closed';
    coder().onReload = () => { coder().status = 'idle'; };
    const result = await health.revive(h.paseo.api, h.team(), 'coder');
    expect(result).toMatchObject({ agentId: 'a-coder', replaced: false });
    expect(result!.message).not.toContain('pane');
    expect(opened).toEqual([]);
    expect(recorded()).toBe('pane-gone');
    expect(coder().metadata).toMatchObject({ team: { id: 'guess', label: 'coder' } });
  });
});

describe('agent-teams team pane', () => {
  test('the RPC takes a team and a member, and the line it prints says what happened', () => {
    expect(openPaneRpc.name).toBe('team.pane');
    expect(openPaneRpc.input.parse({ project: 'guess', label: 'coder' })).toEqual({ project: 'guess', label: 'coder' });
    expect(() => openPaneRpc.input.parse({ project: 'guess' })).toThrow();
    expect(describePane('coder', { paneId: 'P', opened: true, readOnly: false })).toBe('coder: pane opened (P).\n');
    expect(describePane('coder', { paneId: 'P', opened: false, readOnly: false })).toContain('brought to the front');
    expect(describePane('coder', { paneId: 'P', opened: true, readOnly: true })).toContain('read only, nothing was restarted');
  });
});

describe('a member on another Paseo host (its opencode server is on that host\'s loopback)', () => {
  let files: string[];
  let closed: string[];
  let remoteText: (host: string) => Promise<string>;
  const remoteWindows = { ...windows, openFile: async (request: { title: string; file: string }) => { files.push(request.file); const id = `snap-${files.length}`; live?.add(id); return id; }, close: async (_agent: string, pane?: string) => { closed.push(pane!); live?.delete(pane!); } };
  const makeRemote = () => h.store.update('guess', team => { Object.assign(team.members.find(m => m.label === 'reviewer')!, { host: 'mac-mini', serverId: 'srv_remote' }); });

  beforeEach(() => {
    files = [];
    closed = [];
    remoteText = async host => `# snapshot from ${host}\n`;
    makeRemote();
    panes = new Panes({ store: h.store, windows: remoteWindows as never, remoteText: (_p, _t, _m, host) => remoteText(host), exists: () => true });
  });

  test('a click opens a read-only snapshot pane and says what it is', async () => {
    const shown = await show('reviewer');
    expect(shown).toEqual({ paneId: 'snap-1', opened: true, readOnly: true, note: expect.stringMatching(/^reviewer runs on mac-mini: this pane is a read-only snapshot of its last turns; follow it live in Paseo on mac-mini\.$/) });
    expect(readFileSync(files[0]!, 'utf8')).toBe('# snapshot from mac-mini\n');
    expect(entry('reviewer').paneSessionId).toBe('snap-1');
    expect(opened).toEqual([]);
    expect(describePane('reviewer', shown)).toContain('read-only snapshot');
    expect(openPaneRpc.output.parse(shown)).toEqual(shown);
  });

  test('a second click replaces the snapshot (the old pane closes) instead of focusing a stale one', async () => {
    await show('reviewer');
    remoteText = async () => 'newer\n';
    expect(await show('reviewer')).toMatchObject({ paneId: 'snap-2', opened: true });
    expect(closed).toEqual(['snap-1']);
    expect(readFileSync(files[1]!, 'utf8')).toBe('newer\n');
    expect(focused).toEqual([]);
  });

  test('a host that does not answer is a one-line reason, with nothing opened', async () => {
    remoteText = async () => { throw new Error('timed out'); };
    const error = await show('reviewer').then(() => new Error('opened'), e => e as Error);
    expect(error.message).toBe('reviewer runs on mac-mini, which did not answer (timed out): follow it in Paseo on mac-mini.');
    expect(files).toEqual([]);
  });

  test('no way a click on a member ends in "has no pane"', async () => {
    const reasons: string[] = [];
    for (const label of ['orchestrator', 'ghost']) reasons.push(await show(label).then(() => '', e => (e as Error).message));
    remoteText = async () => { throw new Error('x'); };
    reasons.push(await show('reviewer').then(() => '', e => (e as Error).message));
    expect(reasons.filter(Boolean)).toHaveLength(3);
    for (const reason of reasons) { expect(reason).not.toMatch(/has no pane/i); expect(reason).not.toContain('\n'); }
  });
});

describe('a remote member\'s snapshot text', () => {
  const api = (entries: unknown[]) => ({ agents: { ref: () => ({ timeline: { refetch: async (options: unknown) => { expect(options).toMatchObject({ direction: 'tail', wholeTurns: true }); return { entries }; } } }) } }) as never;
  const NOW = new Date('2026-12-20T10:00:00.000Z');

  test('shows the user and assistant messages and the tools used, under a header naming the host', async () => {
    const text = await remoteTranscript(api([{ item: { type: 'user_message', text: 'do it' } }, { item: { type: 'tool_call', name: 'bash' } }, { item: { type: 'assistant_message', text: 'done' } }]), { label: 'reviewer', agentId: 'a' }, 'mac-mini', NOW);
    expect(text).toContain('# reviewer on mac-mini: a snapshot of its last turns, taken 2026-12-20T10:00:00.000Z (read only)');
    expect(text).toContain('## user\ndo it\n');
    expect(text).toContain('[tool: bash]');
    expect(text).toContain('## assistant\ndone\n');
  });

  test('an empty timeline says so', async () => {
    expect(await remoteTranscript(api([]), { label: 'reviewer', agentId: 'a' }, 'mac-mini', NOW)).toContain('(nothing in its timeline yet)');
  });
});

describe('what the follower pane runs, for real', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-teams-follow-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const bin = (name: string, body: string) => { mkdirSync(join(dir, name), { recursive: true }); writeFileSync(join(dir, name, 'paseo'), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return join(dir, name); };
  const run = (command: string[], path: string) => spawnSync(command[0]!, command.slice(1), { env: { PATH: `${path}:/usr/bin:/bin`, PAGER: 'cat' }, input: '\n', encoding: 'utf8' });

  test('a paseo that fails at once is explained in the pane, which waits for Enter, instead of closing', () => {
    const failing = bin('fail', 'echo "cannot reach the daemon" >&2; exit 1');
    for (const readOnly of [false, true]) {
      const out = run(followCommand('a-coder', readOnly), failing);
      expect(out.stdout).toContain(readOnly ? 'paseo logs failed (exit 1)' : 'paseo attach failed (exit 1)');
      expect(out.stdout).toContain('Follow the member in Paseo instead.');
      expect(out.stdout).toContain('Press Enter to close');
      if (readOnly) expect(out.stdout).toContain('cannot reach the daemon');
    }
  });

  test('a missing paseo is explained the same way', () => {
    const out = run(followCommand('a-coder', false), join(dir, 'nowhere'));
    expect(out.stdout).toContain('paseo attach failed (exit 127)');
  });

  test('a paseo that works runs without the message: attach passes the agent id, logs go to the pager', () => {
    const ok = bin('ok', 'echo "args: $*"');
    expect(run(followCommand('a-coder', false), ok).stdout).toBe('args: attach a-coder\n');
    expect(run(followCommand('a-coder', true), ok).stdout).toBe('args: logs a-coder\n');
  });
});

describe('a click on a claude or codex member (no opencode session to attach to)', () => {
  let commands: Array<{ group: string; title: string; cwd: string; command: string[] }>;
  const foreignWindows = { ...windows, openCommand: async (request: { group: string; title: string; cwd: string; command: string[] }) => { commands.push(request); const id = `cmd-${commands.length}`; live?.add(id); return id; } };
  const asProvider = (provider: string, label = 'coder') => h.store.update('guess', team => { team.members.find(m => m.label === label)!.provider = provider; });

  beforeEach(() => {
    commands = [];
    panes = new Panes({ store: h.store, windows: foreignWindows as never, exists: () => true });
  });

  test('a running claude member: a pane that follows its session through Paseo, in its own directory', async () => {
    asProvider('claude');
    const shown = await show();
    expect(shown).toEqual({ paneId: 'cmd-1', opened: true, readOnly: true, note: 'coder is a claude member: this pane follows its session live and is read only; ask the orchestrator to send it work.' });
    expect(commands).toEqual([{ group: 'guess', title: 'coder', cwd: '/agent/cwd', command: followCommand('a-coder', false) }]);
    expect(opened).toEqual([]);
    expect(recorded()).toBe('cmd-1');
    expect(h.paseo.agents.get('a-coder')!.setMetadataCalls).toHaveLength(1);
  });

  test('the same for a codex member, and for a team provider name', async () => {
    asProvider('codex-team');
    expect(await show()).toMatchObject({ opened: true, note: expect.stringContaining('is a codex member') });
    expect(commands[0]!.command).toEqual(followCommand('a-coder', false));
  });

  test('a closed or archived one shows its last session in a pager and is never run again', async () => {
    asProvider('claude');
    const agent = h.paseo.agents.get('a-coder')!;
    agent.status = 'closed';
    expect(await show()).toMatchObject({ opened: true, readOnly: true, note: 'coder is closed: showing its last session, read only' });
    expect(commands[0]!.command).toEqual(followCommand('a-coder', true));
    expect(agent.status).toBe('closed');
    expect(agent.setMetadataCalls).toEqual([]);
  });

  test('a retired member whose provider no roster or charter names is what its saved agent is: followed through Paseo, not attached as opencode', async () => {
    h.store.update('guess', team => {
      team.members = team.members.filter(m => m.label !== 'coder');
      const planned = team.charter!.members.find(m => m.label === 'coder')!;
      delete planned.provider;
      planned.state = 'retired';
      planned.resume = { serverId: 'srv_1', agentId: 'a-coder', retiredAt: 'then' };
    });
    h.paseo.agents.get('a-coder')!.provider = 'claude';
    expect(await show()).toMatchObject({ opened: true, readOnly: true, note: 'coder is closed: showing its last session, read only' });
    expect(commands[0]!.command).toEqual(followCommand('a-coder', true));
    expect(opened).toEqual([]);
  });

  test('a second click focuses the pane the first one opened', async () => {
    asProvider('claude');
    await show();
    expect(await show()).toEqual({ paneId: 'cmd-1', opened: false, readOnly: false });
    expect(commands).toHaveLength(1);
    expect(focused).toEqual(['cmd-1']);
  });

  test('a pane that was closed meanwhile is opened again', async () => {
    asProvider('claude');
    await show();
    live!.delete('cmd-1');
    expect(await show()).toMatchObject({ paneId: 'cmd-2', opened: true });
  });

  test('a machine whose iterm-mcp cannot run commands gets a plain line, not a failure to read', async () => {
    asProvider('claude');
    panes = new Panes({ store: h.store, windows: windows as never, exists: () => true });
    await expect(show()).rejects.toThrow('coder is a claude member and this machine cannot open its pane (the iterm-mcp CLI is missing): follow it in Paseo.');
  });

  test('WindowManager.openCommand runs pane open with the command, and openFile is a pager through it', async () => {
    const calls: string[][] = [];
    const manager = new WindowManager({ run: async args => { calls.push(args); return 'P1\n'; } });
    expect(await manager.openCommand({ group: 'g', title: 'coder', cwd: '/x', command: ['paseo', 'attach', 'a'] })).toBe('P1');
    expect(calls[0]).toEqual(['pane', 'open', '--group', 'g', '--title', 'coder', '--cwd', '/x', '--', 'paseo', 'attach', 'a']);
  });
});
