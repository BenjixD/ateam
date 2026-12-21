import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ApprovalMode } from '../../server/model';
import { PermissionPolicy } from '../../server/team/permissions';
import { decide } from '../../server/team/policy';
import { insideOwnRoots, memberTempDir, memberTempRoot, requestPaths } from '../../server/team/ownPaths';
import { scheduleSweepAfterLoad, sweepOverDaemon } from '../../server/team/sweepAfterLoad';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

// A member's external_directory request that the policy would put to the user (an `manual` team) is allowed when every path it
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

const setUp = (approval: ApprovalMode = 'manual') => {
  logs = [];
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-own-')));
  wt1 = join(base, 'wt', 'coder-1');
  wt2 = join(base, 'wt', 'coder-2');
  repo = join(base, 'repo');
  other = join(base, 'elsewhere');
  tmpChild = memberTempDir('guess', 'coder-1', realpathSync(tmpdir()));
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
  rmSync(join(realpathSync(tmpdir()), 'opencode', 'agent-teams', 'guess'), { recursive: true, force: true });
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

  test('the team folder, the repo the charter assigns, and the member\'s own OpenCode temp dir are allowed', async () => {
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

  test('the shared OpenCode temp folder is not granted wholesale: another member\'s dir, another team\'s dir, the folder and an unrecorded child ask', async () => {
    const tmp = realpathSync(tmpdir());
    const theirs = [memberTempDir('guess', 'coder-2', tmp), memberTempDir('other-team', 'coder-1', tmp), join(tmp, 'opencode'), join(tmp, 'opencode', 'agent-teams'), join(tmp, 'opencode', 'T-387-pr76'), join(tmp, 'opencode', 'agent-teams', 'guess')];
    for (const path of theirs) {
      mkdirSync(path, { recursive: true });
      expect((await asks('coder-1', dir([`${path}/*`]))).verdict?.action, path).toBe('user');
    }
    rmSync(memberTempDir('other-team', 'coder-1', tmp).replace(/\/coder-1$/, ''), { recursive: true, force: true });
    expect((await asks('coder-2', dir([`${tmpChild}/*`]))).verdict?.action).toBe('user');
  });

  // The OpenCode temp folder of the test's own (`TMPDIR`), so a fixture never touches the shared <tmp>/opencode of this machine.
  const inOwnTemp = async (body: (own: string) => Promise<void>) => {
    const saved = process.env.TMPDIR;
    const own = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'agent-teams-rc-')));
    process.env.TMPDIR = own;
    try {
      await body(own);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
      rmSync(own, { recursive: true, force: true });
    }
  };

  test('a reviewer\'s checkout under <tmp>/opencode/rc is allowed; the rest of the OpenCode temp folder still asks', () => inOwnTemp(async own => {
    const checkout = join(own, 'opencode', 'rc', 'pr-120', 'packages', 'plugin');
    const elsewhere = [join(own, 'opencode'), join(own, 'opencode', 'T-387-pr76'), join(own, 'opencode', 'agent-teams'), join(own, 'opencode', 'agent-teams', 'guess'), join(own, 'opencode', 'rcx')];
    for (const path of [checkout, ...elsewhere]) mkdirSync(path, { recursive: true });
    for (const path of [join(own, 'opencode', 'rc'), checkout, `${checkout}/src/x.ts`]) expect((await asks('coder-1', dir([`${path}/*`]))).verdict?.action, path).toBe('allow');
    for (const path of elsewhere) expect((await asks('coder-1', dir([`${path}/*`]))).verdict?.action, path).toBe('user');
  }));

  test('T-914: a worktree of the member\'s own inside its temp dir (coder-1/af/packages/plugin) is allowed, in every spelling of the temp folder', () => inOwnTemp(async own => {
    const nested = join(memberTempDir('guess', 'coder-1', own), 'af', 'packages', 'plugin');
    mkdirSync(nested, { recursive: true });
    for (const path of [nested, nested.replace(/^\/private/, ''), `${nested}/src/x.ts`]) expect((await asks('coder-1', dir([`${path}/*`]))).verdict?.action, path).toBe('allow');
    expect((await asks('coder-2', dir([`${nested}/*`]))).verdict?.action).toBe('user');
  }));

  test('a repo or team folder that holds another member\'s worktree does not make it this member\'s', async () => {
    const inner = join(repo, 'peer-wt');
    mkdirSync(inner);
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-2')!.worktree = { path: inner, branch: 'coder-2/y', repo }; });
    expect((await asks('coder-1', dir([`${repo}/*`]))).verdict?.action).toBe('allow');
    expect((await asks('coder-1', dir([`${inner}/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${inner}/src/file.ts`]))).verdict?.action).toBe('user');
    expect((await asks('coder-2', dir([`${inner}/*`]))).verdict?.action).toBe('allow');
  });

  test('the same holds when another team\'s folder or worktree sits inside this member\'s root', async () => {
    const nested = join(repo, 'team-b');
    mkdirSync(nested);
    h.store.update('guess', team => { team.charter!.repo = repo; });
    const spy = vi.spyOn(h.store, 'list').mockReturnValue([...h.store.list(), { id: 'team-b', members: [{ label: 'x', worktree: { path: nested, branch: 'b', repo } }] } as never]);
    expect((await asks('coder-1', dir([`${nested}/*`]))).verdict?.action).toBe('user');
    spy.mockRestore();
  });

  test('T-914: supervised: the plugin approves a member\'s folder request on the orchestrator\'s behalf, own or not, and logs the path; the user is never asked', async () => {
    h.cleanup();
    rmSync(base, { recursive: true, force: true });
    setUp('supervised');
    for (const [n, path] of [`${wt1}/*`, `${other}/*`, `${wt2}/*`, `${wt1}/../coder-2/*`, '/etc/*', `${repo}/.git/worktrees/x/*`].entries()) {
      const { verdict, answered } = await asks('coder-1', dir([path], `r${n}`));
      expect(verdict, path).toMatchObject({ action: 'allow', reason: expect.stringContaining('on the orchestrator\'s behalf') });
      expect(answered, path).toBe(1);
      expect(logs.join('\n')).toContain(`[${path}]`);
    }
    expect((await asks('coder-1', { id: 'n', provider: 'opencode', name: 'external_directory', kind: 'tool' } as never)).verdict?.action).toBe('allow');
    expect(h.paseo.sends).toHaveLength(0);
  });

  test('G10 C2: supervised: an agent the roster does not back and a member on another host still go to the user', async () => {
    h.cleanup();
    rmSync(base, { recursive: true, force: true });
    setUp('supervised');
    const stranger = await policy.onPermission(h.paseo.api, agent('coder-1', 'opencode-team', 'a-impostor'), dir([`${wt1}/*`]));
    expect(stranger?.action).toBe('user');
    h.store.update('guess', team => { Object.assign(team.members.find(m => m.label === 'coder-1')!, { host: 'mac-mini', cwd: '/srv/work/coder-1/' }); });
    expect((await asks('coder-1', dir(['/srv/work/coder-1/src/*']))).verdict?.action).toBe('user');
  });

  test('G10 C2: supervised: a folder of another team, its members\' worktrees and temp dirs go to the user; a peer\'s of the same team and an unrelated folder do not', async () => {
    h.cleanup();
    rmSync(base, { recursive: true, force: true });
    setUp('supervised');
    const theirs = join(base, 'team-b-wt');
    mkdirSync(join(theirs, 'src'), { recursive: true });
    const spy = vi.spyOn(h.store, 'list').mockReturnValue([...h.store.list(), { id: 'team-b', members: [{ label: 'x', worktree: { path: theirs, branch: 'b', repo } }] } as never]);
    for (const path of [`${theirs}/*`, `${theirs}/src/file.ts`, `${theirs}/../team-b-wt/*`]) expect((await asks('coder-1', dir([path]))).verdict?.action, path).toBe('user');
    expect((await asks('coder-1', dir([`${theirs}/*`, `${other}/*`]))).verdict?.action).toBe('user');
    for (const path of [`${wt2}/*`, `${other}/*`, `${wt1}/*`]) expect((await asks('coder-1', dir([path], `ok-${path}`))).verdict?.action, path).toBe('allow');
    spy.mockRestore();
  });

  test('T-914: a manual team still asks for a folder outside the member\'s own, an agent the roster does not back, and a remote member', async () => {
    expect((await asks('coder-1', dir([`${other}/*`]))).verdict?.action).toBe('user');
    const stranger = await policy.onPermission(h.paseo.api, agent('coder-1', 'opencode-team', 'a-impostor'), dir([`${wt1}/*`]));
    expect(stranger?.action).toBe('user');
  });

  test('autopilot is the user\'s own yes and still allows every directory', async () => {
    h.cleanup();
    rmSync(base, { recursive: true, force: true });
    setUp('autopilot');
    expect((await asks('coder-1', dir([`${other}/*`]))).verdict).toMatchObject({ action: 'allow', reason: expect.stringContaining('autopilot') });
  });

  test('this change grants nothing but external_directory: every other request gets the verdict the approval policy alone gives, shell included', async () => {
    // The blanket allow of a member's ordinary actions in a supervised team is the approval policy's (policy.ts `decide`, case 'action', since phase 4), not this change's.
    const requests = [
      { id: 'b', provider: 'opencode', name: 'bash', kind: 'tool', input: { command: `rm -rf ${wt1}/x` } },
      { id: 'b2', provider: 'opencode', name: 'shell', kind: 'tool', input: { command: `ls ${wt1}` }, description: `${wt1}/*` },
      { id: 'e', provider: 'opencode', name: 'edit', kind: 'tool', input: { patterns: [`${wt1}/a.ts`] } },
      { id: 'm', provider: 'opencode', name: 'iterm-mcp_write_to_terminal', kind: 'tool', mcp: { server: 'iterm-mcp', tool: 'write_to_terminal' }, input: { patterns: [`${wt1}/*`] } },
      { id: 's', provider: 'opencode', name: 'slack_slack_post_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_post_message' }, input: { patterns: [`${wt1}/*`] } },
      { id: 'g', provider: 'opencode', name: 'shell', kind: 'tool', input: { command: 'gh pr merge 1' } },
    ];
    for (const mode of ['supervised', 'manual', 'autopilot'] as const) {
      h.cleanup();
      rmSync(base, { recursive: true, force: true });
      setUp(mode);
      const rules = { approval: mode, external: 'ask' as const, externalTools: ['slack', 'atlassian'], externalRead: [] };
      for (const request of requests) {
        const { verdict } = await asks('coder-1', request as never);
        const alone = decide(request as never, { provider: 'opencode', policyClass: 'member' }, rules);
        expect({ mode, id: request.id, action: verdict?.action }).toEqual({ mode, id: request.id, action: alone.action });
      }
    }
  });

  test('in a manual team no shell command is allowed, not even one on the member\'s own worktree', async () => {
    const shell = { id: 's', provider: 'opencode', name: 'shell', kind: 'tool', input: { command: `touch ${wt1}/x` }, description: `${wt1}/*` } as never;
    expect((await asks('coder-1', shell)).verdict?.action).toBe('user');
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('a broad root does not cover another member\'s folders under the temp dir: its temp dir, a charter member that is not on the roster, another team\'s', async () => {
    const tmp = realpathSync(tmpdir());
    const namespace = join(tmp, 'opencode', 'agent-teams');
    const peerTmp = memberTempDir('guess', 'coder-2', tmp);
    const unlaunched = memberTempDir('guess', 'reviewer-x', tmp);
    const otherTeam = memberTempDir('other-team', 'coder-1', tmp);
    for (const dirPath of [peerTmp, unlaunched, otherTeam]) mkdirSync(dirPath, { recursive: true });
    h.store.update('guess', team => {
      team.charter!.repo = namespace;
      team.charter!.members.push({ ...team.charter!.members[0]!, label: 'reviewer-x' });
    });
    const spy = vi.spyOn(h.store, 'list').mockReturnValue([...h.store.list(), { id: 'other-team', members: [{ label: 'coder-1' }] } as never]);
    for (const path of [peerTmp, `${peerTmp}/src/file.ts`, unlaunched, otherTeam]) {
      expect((await asks('coder-1', dir([`${path}/*`]))).verdict?.action, path).toBe('user');
    }
    expect((await asks('coder-1', dir([`${tmpChild}/*`]))).verdict?.action).toBe('allow');
    expect((await asks('coder-1', dir([`${namespace}/unrecorded/*`]))).verdict?.action).toBe('allow');
    expect((await asks('coder-2', dir([`${peerTmp}/*`]))).verdict?.action).toBe('allow');
    spy.mockRestore();
    rmSync(join(namespace, 'other-team'), { recursive: true, force: true });
  });

  test('G10 C5: a reviewer\'s PR checkout under its own OpenCode temp dir is its own through every spelling of the temp folder (/var, /private/var, /tmp), asked about by no one', async () => {
    const real = realpathSync(tmpdir());
    const spellings = [tmpdir(), real, real.replace(/^\/private/, ''), '/tmp', '/private/tmp'];
    for (const spelled of spellings) {
      const checkout = `${memberTempDir('guess', 'coder-1', spelled)}/pr-120`;
      for (const path of [`${checkout}/*`, `${checkout}/src/file.ts`]) {
        expect((await asks('coder-1', dir([path], `own-${spelled}-${path}`))).verdict?.action, path).toBe('allow');
        expect((await asks('coder-2', dir([path], `peer-${spelled}-${path}`))).verdict?.action, `peer ${path}`).toBe('user');
      }
    }
    expect(h.paseo.sends.filter(send => String(send.text ?? '').startsWith('[permission] coder-1 '))).toHaveLength(0);
  });

  test('G10 C2 + C5: in a supervised team a checkout under the temp dir of a member of this team is automatic, another team\'s is the user\'s, whatever the spelling', async () => {
    h.cleanup();
    rmSync(base, { recursive: true, force: true });
    setUp('supervised');
    const real = realpathSync(tmpdir());
    const spy = vi.spyOn(h.store, 'list').mockReturnValue([...h.store.list(), { id: 'other-team', members: [{ label: 'coder-1' }] } as never]);
    for (const spelled of [tmpdir(), real, '/tmp']) {
      expect((await asks('coder-1', dir([`${memberTempDir('guess', 'coder-2', spelled)}/pr-120/*`], `peer-${spelled}`))).verdict?.action, spelled).toBe('allow');
      expect((await asks('coder-1', dir([`${memberTempDir('other-team', 'coder-1', spelled)}/pr-120/*`], `x-${spelled}`))).verdict?.action, spelled).toBe('user');
    }
    spy.mockRestore();
  });

  test('the same through the team folder: a peer\'s worktree under the folder does not become the member\'s, and the folder itself still does', async () => {
    const tmp = realpathSync(tmpdir());
    const folder = h.store.folder('guess');
    const insideFolder = join(folder, 'wt-peer');
    mkdirSync(insideFolder, { recursive: true });
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-2')!.worktree = { path: insideFolder, branch: 'c2', repo }; });
    expect((await asks('coder-1', dir([`${folder}/reports/*`]))).verdict?.action).toBe('allow');
    expect((await asks('coder-1', dir([`${insideFolder}/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${memberTempDir('guess', 'coder-2', tmp)}/*`]))).verdict?.action).toBe('user');
  });

  test('ownership wins over every root, equal roots included: a charter repo that is a peer\'s worktree, its temp dir, or a worktree both claim', async () => {
    const tmp = realpathSync(tmpdir());
    const peerTmp = memberTempDir('guess', 'coder-2', tmp);
    mkdirSync(peerTmp, { recursive: true });
    for (const shared of [wt2, peerTmp, join(wt2, 'sub')]) {
      mkdirSync(shared, { recursive: true });
      h.store.update('guess', team => { team.charter!.repo = shared; });
      for (const path of [`${shared}/*`, `${shared}`, `${wt2}/src/file.ts`]) {
        expect((await asks('coder-1', dir([path]))).verdict?.action, `${shared} ${path}`).toBe('user');
      }
      expect((await asks('coder-2', dir([`${wt2}/*`]))).verdict?.action, shared).toBe('allow');
    }
    h.store.update('guess', team => { team.charter!.members.find(m => m.label === 'coder-1')!.repo = wt2; });
    expect((await asks('coder-1', dir([`${wt2}/*`]))).verdict?.action).toBe('user');
  });

  test('a worktree two members are both recorded in belongs to neither: both ask', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-2')!.worktree = { path: wt1, branch: 'c2', repo }; });
    expect((await asks('coder-1', dir([`${wt1}/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-2', dir([`${wt1}/*`]))).verdict?.action).toBe('user');
  });

  test('the one exception: a member\'s own recorded worktree strictly inside a peer\'s directory (another team\'s folder), and only that part', async () => {
    const nested = join(wt2, 'mine');
    mkdirSync(nested);
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-1')!.worktree = { path: nested, branch: 'c1', repo }; });
    expect((await asks('coder-1', dir([`${nested}/*`]))).verdict?.action).toBe('allow');
    expect((await asks('coder-1', dir([`${wt2}/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${wt2}/src/*`]))).verdict?.action).toBe('user');
  });

  test('a member on another host always asks in a manual team (a link out of its directory cannot be ruled out from here); autopilot answers it, supervised does not (its paths cannot be checked against another team\'s)', async () => {
    h.store.update('guess', team => { Object.assign(team.members.find(m => m.label === 'coder-1')!, { host: 'mac-mini', cwd: '/srv/work/coder-1/' }); });
    for (const path of ['/srv/work/coder-1/src/*', '/srv/work/coder-1/link/*', '/srv/work/coder-2/*', `${wt1}/*`]) {
      expect((await asks('coder-1', dir([path]))).verdict?.action, path).toBe('user');
    }
    for (const mode of ['supervised', 'autopilot'] as const) {
      h.cleanup();
      rmSync(base, { recursive: true, force: true });
      setUp(mode);
      h.store.update('guess', team => { Object.assign(team.members.find(m => m.label === 'coder-1')!, { host: 'mac-mini', cwd: '/srv/work/coder-1/' }); });
      expect((await asks('coder-1', dir(['/srv/work/coder-1/link/*']))).verdict?.action, mode).toBe(mode === 'autopilot' ? 'allow' : 'user');
    }
  });

  test('the member\'s temp dir is no root when a link on the way leads elsewhere: itself, its team\'s folder, or the shared folders above', async () => {
    const tmp = realpathSync(tmpdir());
    const mine = memberTempDir('guess', 'coder-1', tmp);
    rmSync(join(tmp, 'opencode', 'agent-teams', 'guess'), { recursive: true, force: true });
    mkdirSync(join(tmp, 'opencode', 'agent-teams', 'guess'), { recursive: true });
    symlinkSync(other, mine);
    expect((await asks('coder-1', dir([`${mine}/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${other}/*`]))).verdict?.action).toBe('user');
    rmSync(join(tmp, 'opencode', 'agent-teams', 'guess'), { recursive: true, force: true });
    symlinkSync(other, join(tmp, 'opencode', 'agent-teams', 'guess'));
    expect((await asks('coder-1', dir([`${mine}/*`]))).verdict?.action).toBe('user');
    expect((await asks('coder-1', dir([`${other}/*`]))).verdict?.action).toBe('user');
    rmSync(join(tmp, 'opencode', 'agent-teams', 'guess'), { force: true });
  });

  test('the member\'s temp root is exactly where its name says: a linked temp folder, an odd team id or label, and a dangling link are no root', () => {
    const fakeTmp = join(base, 'faketmp');
    mkdirSync(join(fakeTmp, 'real'), { recursive: true });
    expect(memberTempRoot('t', 'coder-1', fakeTmp)).toBe(join(fakeTmp, 'opencode', 'agent-teams', 't', 'coder-1'));
    rmSync(join(fakeTmp, 'opencode'), { recursive: true, force: true });
    symlinkSync(join(fakeTmp, 'real'), join(fakeTmp, 'opencode'));
    expect(memberTempRoot('t', 'coder-1', fakeTmp)).toBeUndefined();
    rmSync(join(fakeTmp, 'opencode'));
    symlinkSync(join(base, 'missing'), join(fakeTmp, 'opencode'));
    expect(memberTempRoot('t', 'coder-1', fakeTmp)).toBeUndefined();
    rmSync(join(fakeTmp, 'opencode'));
    for (const [teamId, label] of [['..', 'coder-1'], ['t', '..'], ['t', 'a/b'], ['', 'x'], ['t', '.']]) expect(memberTempRoot(teamId!, label!, fakeTmp)).toBeUndefined();
    expect(memberTempRoot('t', 'coder-1', join(base, 'no', 'such', 'tmp'))).toBe(join(base, 'no', 'such', 'tmp', 'opencode', 'agent-teams', 't', 'coder-1'));
  });

  test('a path that cannot be resolved asks: a link that points nowhere, a link loop, and one whose target is outside', async () => {
    symlinkSync(join(base, 'does-not-exist'), join(wt1, 'dangling'));
    symlinkSync(join(wt1, 'loop2'), join(wt1, 'loop1'));
    symlinkSync(join(wt1, 'loop1'), join(wt1, 'loop2'));
    for (const path of [`${wt1}/dangling`, `${wt1}/dangling/*`, `${wt1}/dangling/deeper/file`, `${wt1}/loop1/*`, `${wt1}/not-yet/new.ts`]) {
      const verdict = (await asks('coder-1', dir([path]))).verdict?.action;
      expect(verdict, path).toBe(path.includes('not-yet') ? 'allow' : 'user');
    }
  });

  test('a link whose target appears later does not turn a path under it into an owned one', async () => {
    const later = join(base, 'later');
    symlinkSync(later, join(wt1, 'soon'));
    expect((await asks('coder-1', dir([`${wt1}/soon/*`]))).verdict?.action).toBe('user');
    mkdirSync(later);
    expect((await asks('coder-1', dir([`${wt1}/soon/*`]))).verdict?.action).toBe('user');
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

describe('a reload with nothing else going on (T-878)', () => {
  test('the plugin connects to the daemon itself, decides the requests that were already pending, and closes', async () => {
    const fake = h.paseo.addAgent('a-coder-1', {});
    fake.pendingPermissions = [dir([`${wt1}/*`], 'p1'), dir([`${other}/*`], 'p2')] as never;
    let closed = 0;
    const seen: unknown[] = [];
    const looked = await sweepOverDaemon({ connect: async () => ({ paseo: h.paseo.api, close: async () => { closed++; } }), sweep: async paseo => { seen.push(paseo); return policy.sweep(paseo, h.store.list()); } });
    expect(looked).toBe(2);
    expect(seen).toEqual([h.paseo.api]);
    expect(h.paseo.permissionResponses.map(r => r.requestId)).toEqual(['p1']);
    expect(h.paseo.sends).toHaveLength(1);
    expect(closed).toBe(1);
  });

  test('a daemon that cannot be reached, or a sweep that fails, is logged, closes what it opened, and is not thrown', async () => {
    const lines: string[] = [];
    expect(await sweepOverDaemon({ connect: async () => { throw new Error('refused'); }, sweep: async () => 1, log: m => lines.push(m) })).toBe(0);
    let closed = 0;
    expect(await sweepOverDaemon({ connect: async () => ({ paseo: h.paseo.api, close: async () => { closed++; throw new Error('late'); } }), sweep: async () => { throw new Error('boom'); }, log: m => lines.push(m) })).toBe(0);
    expect(closed).toBe(1);
    expect(lines.join('\n')).toMatch(/refused[\s\S]*boom/);
  });

  test('it is scheduled at load, with no hook, and can be cancelled', async () => {
    vi.useFakeTimers();
    try {
      let connects = 0;
      const deps = { connect: async () => { connects++; return { paseo: h.paseo.api, close: async () => undefined }; }, sweep: async () => 0 };
      scheduleSweepAfterLoad(deps, [10, 50]);
      expect(connects).toBe(0);
      await vi.advanceTimersByTimeAsync(60);
      expect(connects).toBe(2);
      const cancel = scheduleSweepAfterLoad(deps, [10]);
      cancel();
      await vi.advanceTimersByTimeAsync(60);
      expect(connects).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
