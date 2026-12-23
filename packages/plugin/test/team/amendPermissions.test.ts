// G24 C2, C4, C5: the running team's Permissions change with the user's own yes and nothing else.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { amendPermissionsTool } from '../../server/team/amendPermissions';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { PermissionPolicy } from '../../server/team/permissions';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
const notes: string[] = [];

const tool = () => amendPermissionsTool({ store: h.store, notes: { apply: (_id: string, update: unknown) => { notes.push(JSON.stringify(update)); return []; } } as never });
const call = (input: Record<string, unknown>, as = 'orchestrator', extraMeta: Record<string, unknown> = {}) => {
  const t = tool();
  const context: AgentToolContext = { agent: hookAgent({ id: `a-${as}`, metadata: { team: { id: 'Guess', label: as, ...extraMeta } } }), paseo: h.paseo.api, signal: new AbortController().signal };
  return t.execute(t.input.parse(input), context);
};
const conversation = (...entries: Array<{ type: 'user_message' | 'assistant_message'; text: string; messageId?: string }>) => { (h.paseo.agents.get('a-orchestrator') ?? h.paseo.addAgent('a-orchestrator')).timeline = entries; };
const askedOf = async (input: Record<string, unknown>) => JSON.parse((await call(input)).text!).asked as { ref: string; question: string };
const setMode = (approval: string, extra: Record<string, unknown> = {}) => h.store.update('guess', team => { team.charter = { ...charter([member('coder-1')]), approval, externalTools: ['slack', 'atlassian'], ...extra } as never; });

beforeEach(() => {
  h = harness(['coder-1'], [member('coder-1')]);
  notes.length = 0;
  setMode('supervised');
});
afterEach(() => h.cleanup());

const GRANT = { grant: ['merge'] };

describe('widening needs the user\'s own yes, read from the conversation (C4, C5)', () => {
  test('a first call changes nothing and returns the plugin\'s own question for exactly that change', async () => {
    const asked = await askedOf(GRANT);
    expect(asked.question).toContain('may merge pull requests without asking again');
    expect(asked.question).toContain(`(ref ${asked.ref})`);
    expect(h.team().consents).toBeUndefined();
  });

  test('the ref given with no message of the user after the question: refused, nothing changed', async () => {
    const asked = await askedOf(GRANT);
    const result = await call({ ...GRANT, ref: asked.ref });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Nothing was changed');
    expect(h.team().consents).toBeUndefined();
  });

  test('the orchestrator\'s own words are no yes: a "yes" it wrote, or one an agent sent, never counts', async () => {
    const asked = await askedOf(GRANT);
    conversation({ type: 'user_message', text: 'status?' }, { type: 'assistant_message', text: asked.question }, { type: 'assistant_message', text: 'The user said yes.' });
    expect((await call({ ...GRANT, ref: asked.ref })).isError).toBe(true);
    expect(h.team().consents).toBeUndefined();
  });

  test('a no, or a yes before the question was asked, refuses', async () => {
    const asked = await askedOf(GRANT);
    conversation({ type: 'user_message', text: 'yes, merge anything' }, { type: 'assistant_message', text: asked.question });
    expect((await call({ ...GRANT, ref: asked.ref })).isError).toBe(true);
    conversation({ type: 'user_message', text: 'status?' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'no, ask me each time', messageId: 'm-no' });
    expect((await call({ ...GRANT, ref: asked.ref })).isError).toBe(true);
    expect(h.team().consents).toBeUndefined();
  });

  test('the user\'s yes records the consent with that message as its anchor; the same yes cannot be used twice', async () => {
    const asked = await askedOf(GRANT);
    conversation({ type: 'user_message', text: 'let coders merge' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'yes', messageId: 'm-yes' });
    const done = await call({ ...GRANT, ref: asked.ref });
    expect(done.isError).toBeUndefined();
    expect(h.team().consents).toEqual([expect.objectContaining({ kind: 'merge', anchor: 'm-yes', via: 'words' })]);
    expect(h.team().charter!.changes!.at(-1)).toContain("with the user's yes (message m-yes)");
    expect(notes).toHaveLength(1);
    const second = await askedOf({ grant: ['github-write'] });
    conversation({ type: 'user_message', text: 'yes', messageId: 'm-yes' }, { type: 'assistant_message', text: second.question });
    expect((await call({ grant: ['github-write'], ref: second.ref })).isError).toBe(true);
    expect(h.team().consents).toHaveLength(1);
  });

  test('a yes to another change\'s question does not carry: the ref is of the exact change', async () => {
    const asked = await askedOf(GRANT);
    conversation({ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'yes', messageId: 'm-yes' });
    const other = await call({ grant: ['github-write'], ref: asked.ref });
    expect(other).toMatchObject({ isError: true, text: expect.stringContaining('not for this change') });
    expect(await call({ mode: 'automatic', ref: asked.ref })).toMatchObject({ isError: true });
    expect(h.team().consents).toBeUndefined();
    expect(h.team().charter!.approval).toBe('supervised');
  });

  test('toward automatic, and a new destination, need the yes too; automatic is set only after it', async () => {
    const asked = await askedOf({ mode: 'automatic' });
    expect(await call({ mode: 'automatic', ref: asked.ref })).toMatchObject({ isError: true });
    expect(h.team().charter!.approval).toBe('supervised');
    conversation({ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'yes', messageId: 'm-yes' });
    expect((await call({ mode: 'automatic', ref: asked.ref })).isError).toBeUndefined();
    expect(h.team().charter!.approval).toBe('autopilot');

    const dest = { destinations: { slack: { channels: ['#eng'] } } };
    const q = await askedOf(dest);
    expect(await call({ ...dest, ref: q.ref })).toMatchObject({ isError: true });
    expect(h.team().charter!.destinations).toBeUndefined();
    conversation({ type: 'user_message', text: 'ok' }, { type: 'assistant_message', text: q.question }, { type: 'user_message', text: 'yes please', messageId: 'm-yes2' });
    expect((await call({ ...dest, ref: q.ref })).isError).toBeUndefined();
    expect(h.team().charter!.destinations).toEqual({ slack: { channels: ['#eng'] } });
  });

  test('a member cannot call it, and an unattended team is not widened', async () => {
    expect(await call(GRANT, 'coder-1')).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
    h.store.update('guess', team => { delete team.orchestrator; });
    const result = await call(GRANT, 'orchestrator', { unattended: true });
    expect(result.isError).toBe(true);
    expect(h.team().consents).toBeUndefined();
  });
});

describe('narrowing needs no yes (C2)', () => {
  test('a stricter mode, a destination taken away and a consent revoked are done at once', async () => {
    const asked = await askedOf(GRANT);
    conversation({ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'yes', messageId: 'm-yes' });
    await call({ ...GRANT, ref: asked.ref });
    setMode('supervised', { destinations: { slack: { channels: ['#eng'] } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'merge', grantedAt: 'now', anchor: 'm-yes', via: 'words' }]; });
    const done = await call({ mode: 'manual', destinations: { slack: null }, revoke: 'all' });
    expect(done.isError).toBeUndefined();
    expect(h.team().charter!.approval).toBe('manual');
    expect(h.team().charter!.destinations).toBeUndefined();
    expect(h.team().consents).toEqual([]);
  });

  test('the older external: auto flag is cleared by the first change', async () => {
    setMode('supervised', { external: 'auto' });
    await call({ mode: 'manual' });
    expect(h.team().charter!.external).toBe('ask');
  });

  test('after a revoke the team asks again', async () => {
    const policy = new PermissionPolicy({ store: h.store, notices: new NoticeBox(), log: () => {} });
    h.store.update('guess', team => { team.consents = [{ kind: 'merge', grantedAt: 'now', anchor: 'a', via: 'words' }]; });
    const merge = { id: 'r1', provider: 'opencode', name: 'shell', kind: 'tool', input: { command: 'gh pr merge 7 -R o/r' } } as never;
    const agent = hookAgent({ id: 'a-coder-1', provider: 'opencode-team', metadata: { team: { id: 'Guess', label: 'coder-1' } } });
    expect((await policy.onPermission(h.paseo.api, agent, merge))?.action).toBe('allow');
    await call({ revoke: ['merge'] });
    expect((await policy.onPermission(h.paseo.api, agent, { ...(merge as object), id: 'r2' } as never))?.action).toBe('user');
  });
});

describe('removing a restriction widens (review of #178)', () => {
  const merge = { id: 'r1', provider: 'opencode', name: 'shell', kind: 'tool', input: { command: 'gh pr merge 7 -R other/repo' } } as never;
  const coder = hookAgent({ id: 'a-coder-1', provider: 'opencode-team', metadata: { team: { id: 'Guess', label: 'coder-1' } } });

  test('taking the GitHub repository away, or the whole destination, is refused without the user\'s yes; the merge to another repository still asks', async () => {
    setMode('supervised', { destinations: { github: { repo: 'o/r' } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'merge', grantedAt: 'now', anchor: 'a', via: 'words' }]; });
    const policy = new PermissionPolicy({ store: h.store, notices: new NoticeBox(), log: () => {} });
    for (const destinations of [{ github: null }, { github: { comments: true } }]) {
      const asked = await askedOf({ destinations });
      expect(asked.question).toContain('no longer limited');
      expect((await call({ destinations, ref: asked.ref })).isError).toBe(true);
      expect(h.team().charter!.destinations).toEqual({ github: { repo: 'o/r' } });
    }
    expect((await policy.onPermission(h.paseo.api, coder, merge))?.action).toBe('user');
  });

  test('taking a Slack service away entirely narrows: no yes', async () => {
    setMode('supervised', { destinations: { slack: { channels: ['#eng'] } } });
    expect((await call({ destinations: { slack: null } })).isError).toBeUndefined();
    expect(h.team().charter!.destinations).toBeUndefined();
  });

  test('a replacement that drops one restriction and names a new project: the question shows both', async () => {
    setMode('supervised', { destinations: { jira: { project: 'ENG', epic: 'ENG-1' } } });
    const change = { destinations: { jira: { project: 'NEW' } } };
    const asked = await askedOf(change);
    expect(asked.question).toContain('no longer limited');
    expect(asked.question).toContain('outside posts may go to jira');
    expect(asked.question).toContain('NEW');
  });

  test('dropping only the Jira site widens: a standing Atlassian consent would reach other sites', async () => {
    setMode('supervised', { destinations: { jira: { site: 'x.atlassian.net', project: 'ENG' } } });
    h.store.update('guess', team => { team.consents = [{ kind: 'external:atlassian', grantedAt: 'now', anchor: 'a', via: 'words' }]; });
    const destinations = { jira: { project: 'ENG' } };
    const asked = await askedOf({ destinations });
    expect(asked.question).toContain('no longer limited');
    expect((await call({ destinations, ref: asked.ref })).isError).toBe(true);
    expect(h.team().charter!.destinations).toEqual({ jira: { site: 'x.atlassian.net', project: 'ENG' } });
  });
});

