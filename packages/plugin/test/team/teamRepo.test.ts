// `agent-teams team repo`: the repository new worktrees of an approved team are made from, set while the team runs (T-1362).
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { describeRepo } from '../../server/team/teamRepoClient';
import { repoNote, setRepoRpc, setTeamRepo } from '../../server/team/teamRepo';
import { TeamNotes } from '../../server/team/teamState';
import { worktreeSource } from '../../server/worktrees';
import { realPath } from '../../server/worktrees';
import { charter, harness, member, type Harness } from '../helpers/tasks';
import { makeRepo } from '../helpers/repo';

let h: Harness;
afterEach(() => h?.cleanup());

const YES = { confirmed: true };
const setUp = () => {
  h = harness(['coder-1'], [member('coder-1', { worktree: true })]);
  return new TeamNotes(id => h.store.folder(id));
};

describe('setting the repository of an approved team', () => {
  test('the charter\'s repo is the top directory of the repository given (a folder inside it will do), and a team note records it', async () => {
    const notes = setUp();
    const r = makeRepo(h.root);
    const inside = join(r.repo, 'sub');
    mkdirSync(inside);
    const change = await setTeamRepo(h.store, notes, 'guess', inside, YES);
    expect(change).toEqual({ team: expect.any(String), repo: realPath(r.repo), changed: true });
    expect(h.team().charter!.repo).toBe(realPath(r.repo));
    expect(JSON.stringify(notes.read('guess'))).toContain(repoNote(undefined, realPath(r.repo)));
    expect(worktreeSource(h.team().charter!.members[0], h.team().charter, h.team().directory)).toBe(realPath(r.repo));
  });

  test('the same repository again changes and records nothing; another one says what it was', async () => {
    const notes = setUp();
    const a = makeRepo(join(h.root, 'a'));
    const b = makeRepo(join(h.root, 'b'));
    await setTeamRepo(h.store, notes, 'guess', a.repo, YES);
    expect(await setTeamRepo(h.store, notes, 'guess', a.repo, YES)).toMatchObject({ changed: false });
    const moved = await setTeamRepo(h.store, notes, 'guess', b.repo, YES);
    expect(moved).toMatchObject({ changed: true, from: realPath(a.repo), repo: realPath(b.repo) });
    expect(describeRepo(moved)).toContain(`(was ${realPath(a.repo)})`);
    expect(describeRepo({ ...moved, changed: false })).toContain('already');
  });

  test('a member that names its own repository keeps it; members and their worktrees are untouched', async () => {
    const notes = setUp();
    h.store.update('guess', team => { team.charter!.members[0].repo = '/elsewhere/repo'; });
    const r = makeRepo(h.root);
    await setTeamRepo(h.store, notes, 'guess', r.repo, YES);
    expect(worktreeSource(h.team().charter!.members[0], h.team().charter, '/team')).toContain('/elsewhere/repo');
    expect(h.team().members.map(m => m.label)).toEqual(['orchestrator', 'coder-1']);
  });

  test('a folder that is not in a git repository, an unknown team, a team with no charter and an ended team are refused and nothing changes', async () => {
    const notes = setUp();
    await expect(setTeamRepo(h.store, notes, 'guess', h.root, YES)).rejects.toThrow(/is not in a git repository/);
    await expect(setTeamRepo(h.store, notes, 'nobody', h.root, YES)).rejects.toThrow(/No team nobody/);
    expect(h.team().charter!.repo).toBeUndefined();
    h.store.update('guess', team => { delete team.charter; });
    await expect(setTeamRepo(h.store, notes, 'guess', h.root, YES)).rejects.toThrow(/no approved charter/);
    h.store.update('guess', team => { team.charter = charter([member('coder-1')]); team.endedAt = 'now'; });
    await expect(setTeamRepo(h.store, notes, 'guess', h.root, YES)).rejects.toThrow(/has ended/);
    expect(readFileSync(join(h.store.folder('guess'), 'team.json'), 'utf8')).not.toContain('"repo"');
  });

  test('a path that is not absolute is refused: the daemon would read it from its own directory', async () => {
    const notes = setUp();
    for (const path of ['.', '../proj', 'repo']) await expect(setTeamRepo(h.store, notes, 'guess', path, YES)).rejects.toThrow(/is not an absolute path/);
    expect(h.team().charter!.repo).toBeUndefined();
  });

  test('without the user\'s yes nothing changes, whatever the path', async () => {
    const notes = setUp();
    const r = makeRepo(h.root);
    for (const options of [undefined, {}, { confirmed: false }]) await expect(setTeamRepo(h.store, notes, 'guess', r.repo, options)).rejects.toThrow(/needs the user's yes/);
    expect(h.team().charter!.repo).toBeUndefined();
    expect(JSON.stringify(notes.read('guess'))).not.toContain('Repository for new worktrees');
  });

  test('the rpc takes a team and a path, and names the change', () => {
    expect(setRepoRpc.input.safeParse({ project: 'x', repo: '/r' }).success).toBe(true);
    expect(setRepoRpc.input.safeParse({ project: 'x' }).success).toBe(false);
  });
});
