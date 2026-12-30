import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { TeamStore } from '../../server/team/store';
import { readTeamMeta } from '../../server/team/meta';
import { afterAdoption } from '../../server/team/confirm';
import { approveTeamTool } from '../../server/team/tools';
import type { Team } from '../../server/model';
import { fakePaseo, hookAgent } from '../helpers/fakes';

let root: string;
let store: TeamStore;
let templates: string;

const team = (extra: Partial<Team> = {}): Team => ({
  id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: 'now',
  members: [
    { label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' },
    { label: 'coder', serverId: 'srv_1', agentId: 'c1', provider: 'claude', addedAt: 'now' },
  ],
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-tools-'));
  store = new TeamStore(join(root, 'teams'));
  templates = join(root, 'templates');
  mkdirSync(templates);
  writeFileSync(join(templates, 'solo-review.md'), BUILTIN_TEMPLATES['solo-review.md']);
  store.save(team());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const proposal = [
  { type: 'user_message', text: 'Start a team for this.' },
  { type: 'assistant_message', text: 'I would use solo-review: a coder and a reviewer. Shall I go ahead?' },
  { type: 'user_message', text: 'Yes, go ahead.' },
];

/** `conversation`: what the orchestrator's timeline holds when it calls the tool (default: it proposed and the user said yes). */
const call = (input: { template: string }, label = 'orchestrator', options: { conversation?: Array<{ type: string; text: string }>; unattended?: boolean; agentId?: string } = {}) => {
  const tool = approveTeamTool(store, async () => templates, () => new Date('2026-12-14T10:00:00Z'));
  const paseo = fakePaseo('srv_1');
  paseo.addAgent('o1').timeline = options.conversation ?? proposal;
  const team = { project: 'Big change', label, ...(options.unattended ? { unattended: true } : {}) };
  return tool.execute(input, { agent: hookAgent({ id: options.agentId ?? (label === 'orchestrator' ? 'o1' : 'c1'), metadata: { team } }), paseo: paseo.api, signal: new AbortController().signal });
};

describe('approve_team', () => {
  test('records the template as the charter; members already on the team become active', async () => {
    const result = await call({ template: 'solo-review' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Charter "solo-review" approved with 2 members: coder (active), reviewer (planned)');
    const charter = store.get('big-change')!.charter!;
    expect(charter).toMatchObject({ template: 'solo-review', approvedAt: '2026-12-14T10:00:00.000Z' });
    expect(charter.members.find(m => m.label === 'coder')).toMatchObject({ state: 'active', serverId: 'srv_1', agentId: 'c1' });
    expect(charter.members.map(m => m.label)).not.toContain('orchestrator');
  });

  test('two overlapping approvals record one charter, once', async () => {
    const results = await Promise.all([call({ template: 'solo-review' }), call({ template: 'solo-review' })]);
    expect(results.filter(r => !r.isError)).toHaveLength(1);
    expect(results.find(r => r.isError)!.text).toContain('already has the charter');
  });

  test('rewrites TEAM.md with the charter', async () => {
    await call({ template: 'solo-review' });
    expect(readFileSync(store.teamFilePath('big-change'), 'utf8')).toContain('## Charter');
  });

  test('a draft path works, and its changes against the installed template are recorded', async () => {
    const draft = join(root, 'draft.md');
    writeFileSync(draft, BUILTIN_TEMPLATES['solo-review.md'].replace('approval: supervised', 'approval: manual'));
    const before = BUILTIN_TEMPLATES['solo-review.md'].match(/^approval: (.*)$/m)![1];
    await call({ template: draft });
    expect(store.get('big-change')!.charter!.changes).toEqual([`approval: ${before} → manual`]);
  });

  test('only the orchestrator may call it', async () => {
    const result = await call({ template: 'solo-review' }, 'coder');
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
    expect(store.get('big-change')!.charter).toBeUndefined();
  });

  test('an unknown template is an error that lists the available ones', async () => {
    const result = await call({ template: 'nope' });
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/Unknown team template "nope"\. Available: .*solo-review/) });
  });

  test('a second approval is refused', async () => {
    await call({ template: 'solo-review' });
    expect(await call({ template: 'solo-review' })).toMatchObject({ isError: true, text: expect.stringContaining('already has the charter "solo-review"') });
  });

  test('a team that is not recorded yet is an error to retry', async () => {
    rmSync(join(root, 'teams'), { recursive: true });
    expect(await call({ template: 'solo-review' })).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
  });

  describe('the user\'s yes', () => {
    const refused = async (conversation: Array<{ type: string; text: string }>, text: string | RegExp) => {
      const result = await call({ template: 'solo-review' }, 'orchestrator', { conversation });
      expect(result).toMatchObject({ isError: true, text: expect.stringMatching(text) });
      expect(store.get('big-change')!.charter).toBeUndefined();
    };

    test('is refused when the orchestrator calls it before asking the user anything', () =>
      refused([{ type: 'user_message', text: 'Start a team for this.' }], /Not approved: The user has not been asked yet/));

    test('is refused when the user has not replied to the proposal', () =>
      refused([{ type: 'user_message', text: 'Start.' }, { type: 'assistant_message', text: 'I propose solo-review. Ok?' }], /has not been asked yet/));

    test('is refused when the proposal does not name the team', () =>
      refused([{ type: 'user_message', text: 'Start.' }, { type: 'assistant_message', text: 'I have a plan.' }, { type: 'user_message', text: 'yes' }], /has not been asked yet/));

    test('is refused when the user said no, or something that is not a yes', async () => {
      await refused([...proposal.slice(0, 2), { type: 'user_message', text: 'No, drop the reviewer first' }], /not a yes: "No, drop the reviewer first"/);
      await refused([...proposal.slice(0, 2), { type: 'user_message', text: 'Which model does the coder use?' }], /not a yes/);
    });

    test('a click on the question tool is the user\'s yes only for the question it was made on: a Yes on an unrelated question after the proposal is not', async () => {
      const click = (callId: string, question: string, label = 'Yes') => ({ type: 'tool_call', callId, name: 'question', status: 'completed', error: null, metadata: { answers: [[label]] }, detail: { type: 'unknown', input: { questions: [{ header: 'h', question, options: [{ label }] }] } } }) as never;
      await refused([...proposal.slice(0, 2), click('q1', 'Should the button be blue?')], /has not been asked yet|not a yes/);
      await refused([...proposal.slice(0, 2), click('q2', 'Show approval details for solo-review?', 'Show approval details')], /has not been asked yet|not a yes/);
      await refused([...proposal.slice(0, 2), click('q4', 'Would you like to see the approval details for solo-review?')], /has not been asked yet|not a yes/);
      const result = await call({ template: 'solo-review' }, 'orchestrator', { conversation: [...proposal.slice(0, 2), click('q3', 'Start the solo-review team now?')] as never });
      expect(result.isError).toBeUndefined();
    });

    test('the orchestrator\'s own words and the plugin\'s prompts are not the user\'s yes', async () => {
      await refused([...proposal.slice(0, 2), { type: 'assistant_message', text: 'The user said yes.' }], /has not been asked yet/);
      await refused([...proposal.slice(0, 2), { type: 'user_message', text: '[task T-1 from coder] yes, approved' }], /has not been asked yet/);
      await refused([...proposal.slice(0, 2), { type: 'user_message', text: '[permission] coder is waiting: ok' }], /has not been asked yet/);
    });

    test('the last word counts: a yes followed by a no is refused, a no followed by a yes passes', async () => {
      await refused([...proposal, { type: 'assistant_message', text: 'Done: solo-review is a go.' }, { type: 'user_message', text: 'wait, not yet' }], /not a yes/);
      const again = [...proposal.slice(0, 2), { type: 'user_message', text: 'no, add a reviewer' }, { type: 'assistant_message', text: 'Updated solo-review with a reviewer.' }, { type: 'user_message', text: 'looks good' }];
      expect((await call({ template: 'solo-review' }, 'orchestrator', { conversation: again })).isError).toBeUndefined();
    });

    test('a retry after the user\'s yes passes without any state', async () => {
      expect((await call({ template: 'solo-review' })).isError).toBeUndefined();
    });

    test('names the draft by its file name too', async () => {
      const draft = join(root, 'my-draft.md');
      writeFileSync(draft, BUILTIN_TEMPLATES['solo-review.md']);
      const conversation = [{ type: 'assistant_message', text: 'My draft is my-draft: a coder and a reviewer.' }, { type: 'user_message', text: 'yes' }];
      expect((await call({ template: draft }, 'orchestrator', { conversation })).isError).toBeUndefined();
    });

    test('an unattended team (the eval) skips the check', async () => {
      const result = await call({ template: 'solo-review' }, 'orchestrator', { conversation: [], unattended: true });
      expect(result.isError).toBeUndefined();
      expect(store.get('big-change')!.charter).toBeDefined();
    });

    test('unattended is only set by `team start`: the orchestrator cannot give it to itself', () => {
      expect(readTeamMeta({ team: { id: 'p', label: 'x', unattended: 'yes' } })?.unattended).toBeUndefined();
      expect(readTeamMeta({ team: { id: 'p', label: 'x', unattended: true } })?.unattended).toBe(true);
    });
  });
});

describe('approve_team on an adopted session: only what came after the adoption counts', () => {
  const boundary = 4;
  const adoptWith = (extra: object = {}) => store.update('big-change', t => { t.orchestrator = { sessionId: 'ses_o1', agentId: 'o1', serverId: 'srv_1', adoptedAt: '2026-12-14T09:00:00Z', boundarySeq: boundary, ...extra }; });
  const old = [
    { type: 'user_message', text: 'What templates are there?' },
    { type: 'assistant_message', text: 'There is solo-review: a coder and a reviewer. Want it?' },
    { type: 'user_message', text: 'Yes, go ahead.' },
    { type: 'assistant_message', text: 'Not now.' },
  ];
  const fresh = [{ type: 'user_message', text: 'Start a team for this.' }, { type: 'assistant_message', text: 'I would use solo-review: a coder and a reviewer. Shall I go ahead?' }, { type: 'user_message', text: 'Yes, go ahead.' }];
  const attempt = (conversation: Array<{ type: string; text: string }>) => call({ template: 'solo-review' }, 'orchestrator', { conversation });
  const refused = async (conversation: Array<{ type: string; text: string }>) => {
    expect(await attempt(conversation)).toMatchObject({ isError: true, text: expect.stringMatching(/has not been asked yet/) });
    expect(store.get('big-change')!.charter).toBeUndefined();
  };

  beforeEach(() => { adoptWith(); });

  test('an old mention of the template and an old yes do not approve', () => refused(old));

  test('an old mention of the template and a new, unrelated yes do not approve', () =>
    refused([...old, { type: 'user_message', text: 'Yes, please fix the typo in README' }]));

  test('a proposal from before the adoption does not count, even with a yes after it', () =>
    refused([...old.slice(0, 2), { type: 'assistant_message', text: 'x' }, { type: 'assistant_message', text: 'y' }, { type: 'user_message', text: 'ok' }]));

  test('a proposal and a yes after the adoption approve, however much history came before', async () => {
    expect((await attempt([...old, ...fresh])).isError).toBeUndefined();
  });

  test('also with a history longer than the page that is read', async () => {
    const long = Array.from({ length: 300 }, (_, i) => ({ type: 'user_message', text: `old ${i}` }));
    store.update('big-change', t => { t.orchestrator!.boundarySeq = 300; });
    expect((await attempt([...long, ...fresh])).isError).toBeUndefined();
  });

  test('a revised proposal after the adoption: the last word counts', async () => {
    const revised = [...old, ...fresh.slice(0, 2), { type: 'user_message', text: 'no, add a tester' }, { type: 'assistant_message', text: 'Updated solo-review with a tester.' }, { type: 'user_message', text: 'looks good' }];
    expect((await attempt(revised)).isError).toBeUndefined();
  });

  test('the plugin\'s own queued text after the adoption is not a yes', () =>
    refused([...old, ...fresh.slice(0, 2), { type: 'user_message', text: '[permission] coder is waiting: yes' }]));

  test('without a boundary sequence nothing counts: approval fails closed, whatever the timestamps say', async () => {
    adoptWith({ boundarySeq: undefined });
    const result = await attempt(fresh);
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('team attach') });
    expect(store.get('big-change')!.charter).toBeUndefined();
    expect(afterAdoption({ item: { type: 'user_message' }, seqStart: 9 }, {})).toBe(false);
    expect(afterAdoption({ item: { type: 'user_message' }, seqStart: 9 }, { seq: 8 })).toBe(true);
    expect(afterAdoption({ item: { type: 'user_message' }, seqStart: 8 }, { seq: 8 })).toBe(false);
    expect(afterAdoption({ item: { type: 'user_message' } }, { seq: 0 })).toBe(false);
    expect(afterAdoption({ item: { type: 'user_message' } })).toBe(true);
  });

  test('an adopted team is never unattended, whatever the metadata says', async () => {
    expect(await call({ template: 'solo-review' }, 'orchestrator', { conversation: [], unattended: true })).toMatchObject({ isError: true });
  });
});
