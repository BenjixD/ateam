import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ApprovalMode } from '../../server/model';
import { PermissionPolicy } from '../../server/team/permissions';
import { insideOwnRoots, requestPaths } from '../../server/team/ownPaths';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

// A member's external_directory request that the policy would put to the user (an `everywhere` team) is allowed when every path it
// names is inside what the team recorded for that member: its own worktree, the team folder, its charter repo, the OpenCode temp dir.
let h: Harness;
let policy: PermissionPolicy;
let base: string;
let wt1: string;
let wt2: string;
let repo: string;
let other: string;
let tmpChild: string;
let logs: string[] = [];

const setUp = (approval: ApprovalMode = 'everywhere') => {
  logs = [];
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-own-')));
  wt1 = join(base, 'wt', 'coder-1');
  wt2 = join(base, 'wt', 'coder-2');
  repo = join(base, 'repo');
  other = join(base, 'elsewhere');
  tmpChild = join(realpathSync(tmpdir()), 'opencode', 'agent-teams-own-test');
  for (const dir of [wt1, wt2, repo, other, join(wt1, 'src'), tmpChild]) mkdirSync(dir, { recursive: true });
  const members = [member('coder-1'), member('coder-2'), member('comm', { kind: 'communicator' })];
  h = harness(['coder-1', 'coder-2', 'comm'], members);
  h.store.update('guess', team => {
    team.charter = { ...charter(members), approval, repo, externalTools: ['slack'] };
    team.members.find(m => m.label === 'coder-1')!.worktree = { path: wt1, branch: 'coder-1/x', repo };
    team.members.find(m => m.label === 'coder-2')!.worktree = { path: wt2, branch: 'coder-2/x', repo };
  });
  policy = new PermissionPolicy({ store: h.store, log: m => logs.push(m) });
};
beforeEach(() => setUp());
afterEach(() => {
  h.cleanup();
  rmSync(base, { recursive: true, force: true });
  rmSync(tmpChild, { recursive: true, force: true });
});

const agent = (label: string, provider = 'opencode-team', id = `a-${label}`) => hookAgent({ id, provider, metadata: { team: { id: 'Guess', label } } });
const dir = (patterns: string[], id = 'req_1') => ({ id, provider: 'opencode', name: 'external_directory', kind: 'tool', input: { patterns }, description: `Scope: ${patterns.join(', ')}` }) as never;
const asks = async (label: string, request: never, provider?: string) => {
  const before = h.paseo.permissionResponses.length;
  const verdict = await policy.onPermission(h.paseo.api, agent(label, provider), request);
  return { verdict, answered: h.paseo.permissionResponses.length - before };
};

describe('external_directory inside a member\'s own roots is answered without the user (T-875)', () => {
  test('its own worktree, as a directory or a glob under it, is allowed, and the orchestrator is not told', async () => {
    for (const pattern of [`${wt1}/*`, `${wt1}/src/*`, `${wt1}`, `${wt1}/src/file.ts`]) {
      const { verdict, answered } = await asks('coder-1', dir([pattern]));
      expect(verdict?.action, pattern).toBe('allow');
      expect(answered, pattern).toBe(1);
    }
    expect(h.paseo.permissionResponses.every(r => (r.response as { behavior: string }).behavior === 'allow')).toBe(true);
    expect(h.paseo.sends).toEqual([]);
  });

  test('the team folder, the repo the charter assigns, and the OpenCode temp dir are allowed', async () => {
    for (const path of [`${h.store.folder('guess')}/reports/*`, `${h.store.folder('guess')}/goals/*`, `${repo}/*`, `${tmpChild}/*`]) {
      expect((await asks('coder-1', dir([path]))).verdict?.action, path).toBe('allow');
    }
  });

  test('a member\'s own repo in the charter counts, and the metadata path is read as well as the patterns', async () => {
    const mine = join(base, 'mine');
    mkdirSync(mine);
    h.store.update('guess', team => { team.charter!.members.find(m => m.label === 'coder-1')!.repo = mine; });
    expect((await asks('coder-1', dir([`${mine}/*`]))).verdict?.action).toBe('allow');
    const withMeta = { id: 'r2', provider: 'opencode', name: 'external_directory', kind: 'tool', input: { patterns: [`${wt1}/*`], metadata: { parentDir: other } } } as never;
    expect((await asks('coder-1', withMeta)).verdict?.action).toBe('user');
  });

  test('another member\'s worktree asks (and the orchestrator is told), though it is a worktree of the same team', async () => {
    const { verdict, answered } = await asks('coder-1', dir([`${wt2}/*`]));
    expect(verdict?.action).toBe('user');
    expect(answered).toBe(0);
    expect(h.paseo.sends).toHaveLength(1);
    const swapped = await asks('coder-2', dir([`${wt1}/src/*`]));
    expect(swapped.verdict?.action).toBe('user');
  });

  test('a path outside every root asks: a sibling folder, the home folder, and a name that only starts like a root', async () => {
    for (const path of [`${other}/*`, '/etc/*', '/Users/someone/.ssh/*', `${wt1}-evil/*`, '/*', `${base}/*`]) {
      expect((await asks('coder-1', dir([path]))).verdict?.action, path).toBe('user');
    }
  });

  test('a `..` that escapes a root asks, whether it leaves the root or comes back into another member\'s', async () => {
    for (const path of [`${wt1}/../coder-2/*`, `${wt1}/src/../../..`, `${wt1}/../elsewhere`, `${repo}/../elsewhere/*`, `${wt1}/src/../*`]) {
      expect((await asks('coder-1', dir([path]))).verdict?.action, path).toBe('user');
    }
  });

  test('a symlink inside a root that points out of it asks', async () => {
    symlinkSync(other, join(wt1, 'link'));
    expect((await asks('coder-1', dir([`${wt1}/link/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${wt1}/link/deeper/file`]))).verdict?.action).toBe('user');
  });

  test('every path the request names must be inside: one outside, a glob in the middle, or none at all asks', async () => {
    expect((await asks('coder-1', dir([`${wt1}/*`, `${other}/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${wt1}/*/secret`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${wt1}/*.ts`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', { id: 'r', provider: 'opencode', name: 'external_directory', kind: 'tool' } as never)).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir(['relative/path']))).verdict?.action).toBe('user');
  });

  test('what the agent says about itself does not give a root: an agent the roster does not back, and another provider, ask', async () => {
    const stranger = await policy.onPermission(h.paseo.api, agent('coder-1', 'opencode-team', 'a-impostor'), dir([`${wt1}/*`]));
    expect(stranger?.action).toBe('user');
    expect((await asks('coder-1', dir([`${wt1}/*`]), 'claude-team')).verdict?.action).toBe('user');
  });

  test('the orchestrator keeps asking, and a member on another host is not matched against this machine\'s paths', async () => {
    expect((await asks('orchestrator', dir([`${wt1}/*`]))).verdict?.action).toBe('user');
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-1')!.host = 'mac-mini'; });
    expect((await asks('coder-1', dir([`${wt1}/*`]))).verdict?.action).toBe('user');
  });

  test('nothing else is let through: a shell command, an edit, an MCP tool and a post still ask or are refused', async () => {
    const shell = { id: 's', provider: 'opencode', name: 'shell', kind: 'tool', input: { command: `ls ${wt1}` }, description: `${wt1}/*` } as never;
    const edit = { id: 'e', provider: 'opencode', name: 'edit', kind: 'tool', input: { patterns: [`${wt1}/a.ts`] } } as never;
    const slack = { id: 'm', provider: 'opencode', name: 'slack_slack_post_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_post_message' }, input: { patterns: [`${wt1}/*`] } } as never;
    expect((await asks('coder-1', shell)).verdict?.action).toBe('user');
    expect((await asks('coder-1', edit)).verdict?.action).toBe('user');
    expect((await asks('coder-1', slack)).verdict).toMatchObject({ action: 'deny' });
  });

  test('an orchestrator-only team is unchanged: members\' directory requests were allowed and still are, own paths or not', async () => {
    h.cleanup();
    rmSync(base, { recursive: true, force: true });
    setUp('orchestrator-only');
    expect((await asks('coder-1', dir([`${other}/*`]))).verdict).toMatchObject({ action: 'allow', reason: expect.stringContaining('orchestrator-only') });
  });
});

describe('the paths a request names', () => {
  test('patterns, metadata and a description of lines; a directory glob is the directory; anything else is not a path', () => {
    expect(requestPaths({ input: { patterns: ['/a/b/*', '/c/**', '/d'] } })).toEqual(['/a/b', '/c', '/d']);
    expect(requestPaths({ input: { metadata: { filepath: '/a/b.ts', parentDir: '/a' } } })).toEqual(['/a/b.ts', '/a']);
    expect(requestPaths({ description: '/a/b\n/c/d' })).toEqual(['/a/b', '/c/d']);
    expect(requestPaths({ description: 'Access external directory' })).toBeUndefined();
    expect(requestPaths({ input: { patterns: ['/a/../b'] } })).toBeUndefined();
    expect(requestPaths({ input: { patterns: ['/a/*/b'] } })).toBeUndefined();
    expect(requestPaths({ input: { patterns: [42] } })).toBeUndefined();
    expect(insideOwnRoots({ input: { patterns: ['/a/b/*'] } }, [])).toBe(false);
  });
});

describe('a reload of the plugin decides what waited meanwhile', () => {
  const pending = (label: string, requests: unknown[]) => {
    const fake = h.paseo.addAgent(`a-${label}`, {});
    fake.pendingPermissions = requests as never;
  };

  test('a waiting request inside the member\'s own roots is allowed; one outside is left to the user and told; the others are untouched', async () => {
    pending('coder-1', [dir([`${wt1}/*`], 'p1'), dir([`${other}/*`], 'p2')]);
    pending('coder-2', [dir([`${wt2}/*`], 'p3'), dir([`${wt1}/*`], 'p4')]);
    const decided = await policy.sweep(h.paseo.api, h.store.list());
    expect(decided).toBe(4);
    expect(h.paseo.permissionResponses.map(r => `${r.agentId}:${r.requestId}`).sort()).toEqual(['a-coder-1:p1', 'a-coder-2:p3']);
    expect(h.paseo.sends.map(s => (s.text as string).match(/Request id: (\w+)/)?.[1]).sort()).toEqual(['p2', 'p4']);
  });

  test('members on other hosts are skipped, and a member that cannot be read does not stop the others', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-2')!.host = 'mac-mini'; });
    pending('coder-2', [dir([`${wt2}/*`], 'p3')]);
    pending('coder-1', [dir([`${wt1}/*`], 'p1')]);
    expect(await policy.sweep(h.paseo.api, h.store.list())).toBe(1);
    expect(h.paseo.permissionResponses.map(r => r.requestId)).toEqual(['p1']);
  });
});
