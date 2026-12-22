import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { parseTemplate } from '../../server/teams/format';
import { explicitRequest, followUpsAnswered } from '../../server/team/explicit';
import { TeamStore } from '../../server/team/store';
import { approveTeamTool } from '../../server/team/tools';
import type { Team } from '../../server/model';
import { fakePaseo, hookAgent } from '../helpers/fakes';

const NAMES = ['feature-team', 'full-team', 'research-pair', 'solo-review'];
const builtin = (file: string) => parseTemplate(BUILTIN_TEMPLATES[file]).template!;

const draftText = (members: string, header = 'approval: supervised\n') => `---\nformat: 1\nname: mine\n${header}---\n${members}`;
const draft = (members: string, header?: string) => {
  const parsed = parseTemplate(draftText(members, header));
  if (!parsed.template) throw new Error(parsed.errors.join('; '));
  return parsed.template;
};

const byName = (text: string, file = 'solo-review.md') => explicitRequest(text, { template: builtin(file), templateNames: NAMES, byName: true });
const byDraft = (text: string, template = draft('## reviewer x2\nrole: Reviews\n')) => explicitRequest(text, { template, templateNames: NAMES, byName: false });

describe('an explicit request, template named (Tier 1)', () => {
  test('a go-ahead that names exactly the approved template is explicit', () => {
    expect(byName('Start the solo-review team for the parser fix.').ok).toBe(true);
    expect(byName('please use solo-review for this').ok).toBe(true);
  });

  test('a mention is not consent: questions, comparisons, negations, other templates', () => {
    expect(byName('What does solo-review include?').ok).toBe(false);
    expect(byName('Compare solo-review and full-team').ok).toBe(false);
    expect(byName('Start solo-review or maybe full-team').ok).toBe(false);
    expect(byName('I don\'t want solo-review, just start two reviewers').ok).toBe(false);
    expect(byName('No, not solo-review').ok).toBe(false);
    expect(byName('Start a team for the parser fix.').ok).toBe(false);
    expect(byName('the solo-review template looks fine').ok).toBe(false);
  });

  test('harness text and long pastes are not requests', () => {
    expect(byName('<background-result kind="subagent"> start solo-review').ok).toBe(false);
    expect(byName('[task T-1 from coder] start solo-review').ok).toBe(false);
    expect(byName(`start solo-review ${'x '.repeat(3000)}`).ok).toBe(false);
  });
});

describe('an explicit request, roles and models named (Tier 2)', () => {
  const ask = 'Bring up two reviewers, sonnet + gpt 5.6 on openrouter, both review the PR and compare.';

  test('a draft whose roles and counts are all in the message is explicit', () => {
    const template = draft('## reviewer x2\nrole: Reviews\n');
    expect(byDraft(ask, template).ok).toBe(true);
    expect(byDraft('start 2 reviewers please', template).ok).toBe(true);
  });

  test('each model must be one the message names, with its version and routing provider', () => {
    expect(byDraft('Bring up a reviewer on gpt 5.6 on openrouter', draft('## reviewer\nrole: R\nmodel: openrouter/openai/gpt-5.6\n')).ok).toBe(true);
    expect(byDraft('Bring up a reviewer on gpt 5.6 on openrouter', draft('## reviewer\nrole: R\nmodel: openrouter/openai/gpt-4o\n'))).toMatchObject({ ok: false, reason: expect.stringContaining('gpt 5.6') });
    expect(byDraft('Bring up a reviewer on gpt 5.6', draft('## reviewer\nrole: R\nmodel: openrouter/openai/gpt-5.6\n'))).toMatchObject({ ok: false, reason: expect.stringContaining('openrouter') });
    expect(byDraft('Bring up a reviewer on sonnet', draft('## reviewer\nrole: R\nmodel: openrouter/qwen/qwen3-coder\n'))).toMatchObject({ ok: false });
  });

  test('sections of one role (reviewer, reviewer-gpt) count together', () => {
    const template = draft('## reviewer\nrole: Reviews\nmodel: claude-sonnet-4-6\n\n## reviewer-gpt\nrole: Reviews\nkind: reviewer\nmodel: openrouter/openai/gpt-5.6\nprovider: opencode\n');
    expect(byDraft(ask, template).ok).toBe(true);
    expect(byDraft('Bring up a reviewer on sonnet', template)).toMatchObject({ ok: false });
  });

  test('a member or a count the message does not ask for is not explicit', () => {
    expect(byDraft('Start two reviewers', draft('## reviewer x3\nrole: R\n'))).toMatchObject({ ok: false, reason: expect.stringContaining('3 reviewers') });
    expect(byDraft('Start two reviewers', draft('## reviewer x2\nrole: R\n\n## watcher\nrole: W\n'))).toMatchObject({ ok: false, reason: expect.stringContaining('watcher') });
    expect(byDraft('Start a reviewer', draft('## reviewer x2\nrole: R\n'))).toMatchObject({ ok: false });
    expect(byDraft('the reviewers said it is fine', draft('## reviewer x2\nrole: R\n'))).toMatchObject({ ok: false });
  });

  test('a draft cannot widen what the team may do', () => {
    expect(byDraft('Start two reviewers', draft('## reviewer x2\nrole: R\n', 'approval: autopilot\n'))).toMatchObject({ ok: false, reason: expect.stringContaining('autopilot') });
    const auto = (text: string) => byDraft(text, draft('## reviewer x2\nrole: R\n', 'approval: autopilot\n'));
    // "automatic" is an ordinary word and is not read as consent to Autopilot, whatever the sentence around it.
    for (const text of ['Start two reviewers; the build runs automatic checks', 'Start two reviewers. Use automatic approval', 'Start two reviewers and use automatic mode', 'Start two reviewers, not automatic approval', 'Start two reviewers to write a guide on automatic approval', 'Start two reviewers. Approvals set to automatic', 'Start two reviewers with automatic permissions, no questions']) expect(auto(text)).toMatchObject({ ok: false });
    for (const text of ['Start two reviewers on autopilot', 'Start two reviewers with approve-all']) expect(auto(text)).toMatchObject({ ok: true });
    expect(byDraft('Start two reviewers', draft('## reviewer x2\nrole: R\n', 'approval: supervised\nexternal: auto\n'))).toMatchObject({ ok: false });
    expect(byDraft('Start two reviewers', draft('## reviewer x2\nrole: R\nhost: elsewhere\ncwd: /x\n'))).toMatchObject({ ok: false });
  });
});

describe('approve_team on an explicit request', () => {
  let root: string;
  let store: TeamStore;
  let templates: string;
  const team = (): Team => ({
    id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: 'now',
    members: [{ label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' }],
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-explicit-'));
    store = new TeamStore(join(root, 'teams'));
    templates = join(root, 'templates');
    mkdirSync(templates);
    for (const file of ['solo-review.md', 'full-team.md']) writeFileSync(join(templates, file), BUILTIN_TEMPLATES[file]);
    store.save(team());
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const call = (template: string, conversation: Array<{ type: string; text: string; messageId?: string }>, implied = true) => {
    const tool = approveTeamTool(store, async () => templates, () => new Date('2026-12-14T10:00:00Z'), undefined, async () => implied);
    const paseo = fakePaseo('srv_1');
    paseo.addAgent('o1').timeline = conversation;
    return tool.execute({ template }, { agent: hookAgent({ id: 'o1', metadata: { team: { id: 'Big change', label: 'orchestrator' } } }), paseo: paseo.api, signal: new AbortController().signal });
  };
  const adopt = (extra: object = {}) => store.update('big-change', t => { t.orchestrator = { sessionId: 'ses_o1', agentId: 'o1', serverId: 'srv_1', adoptedAt: 'x', boundarySeq: 1, ...extra }; });

  test('a live message naming the template approves it with no proposal; the charter records the message', async () => {
    const result = await call('solo-review', [{ type: 'user_message', text: 'Start solo-review for the parser fix.', messageId: 'msg_42' }]);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('on the user\'s own request');
    expect(store.get('big-change')!.charter!.changes).toEqual([expect.stringContaining('message msg_42')]);
  });

  test('the same message does nothing when the setting is off, and a vague one is refused with the reason', async () => {
    expect(await call('solo-review', [{ type: 'user_message', text: 'Start solo-review for the parser fix.' }], false)).toMatchObject({ isError: true, text: expect.stringContaining('has not been asked yet') });
    const vague = await call('solo-review', [{ type: 'user_message', text: 'Can you look at the parser?' }]);
    expect(vague).toMatchObject({ isError: true, text: expect.stringMatching(/not explicit enough.*question/) });
    expect(store.get('big-change')!.charter).toBeUndefined();
  });

  describe('a yes that came from another agent', () => {
    const proposal = { type: 'assistant_message', text: 'I would use solo-review: one reviewer. Do you approve?' };
    const agentYes = (sender: object, text = 'Yes, approved. Launch the team as proposed.') => ({ type: 'tool_call', name: 'agent_message', agentMessage: { event: 'message', sender, text } }) as never;

    test('is refused, and the refusal says an agent sent it and not the user', async () => {
      const result = await call('solo-review', [proposal as never, agentYes({ id: '17594b83-396b' })], false);
      expect(result).toMatchObject({ isError: true, text: expect.stringContaining('came from the agent 17594b83-396b, not from the user') });
      expect(result.text).toContain('only the user\'s own message does');
      expect(result.text).toMatch(/^Not approved: The user has not answered yet/);
      expect(result.text).not.toContain('has not been asked yet');
      expect(result.text).toContain('reply directly in this conversation');
      expect(result.text).not.toContain('sent as the user');
      expect(store.get('big-change')!.charter).toBeUndefined();
      expect(await call('solo-review', [proposal as never, agentYes({ id: 'x1', label: 'coder-2' })], false)).toMatchObject({ text: expect.stringContaining('came from the agent coder-2, not from the user') });
      expect(await call('solo-review', [proposal as never, agentYes({})], false)).toMatchObject({ text: expect.stringContaining('came from another agent, not from the user') });
    });

    test('a note that is not a yes, or a yes before the user\'s own reply, adds nothing; the user\'s yes approves', async () => {
      expect((await call('solo-review', [proposal as never, agentYes({ id: 'a' }, 'task T-1 is done')], false)).text).not.toContain('not from the user');
      const user = { type: 'user_message', text: 'Yes, approved.' };
      expect((await call('solo-review', [proposal as never, agentYes({ id: 'a' }), user], false)).isError).toBeUndefined();
      expect((await call('solo-review', [proposal as never, agentYes({ id: 'a' }), { type: 'user_message', text: 'Not yet, change it.' }], false)).text).not.toContain('came from');
    });
  });

  test('a draft of the orchestrator\'s is checked against the message; extra members refuse', async () => {
    const ok = join(root, 'ok.md');
    writeFileSync(ok, draftText('## reviewer x2\nrole: Reviews\n'));
    const bad = join(root, 'bad.md');
    writeFileSync(bad, draftText('## reviewer x2\nrole: Reviews\n\n## coder\nrole: Codes\nworktree: yes\n'));
    const message = [{ type: 'user_message', text: 'Bring up two reviewers to review and compare.' }];
    expect(await call(bad, message)).toMatchObject({ isError: true, text: expect.stringContaining('coder') });
    expect((await call(ok, message)).isError).toBeUndefined();
  });

  test('a yes to a proposal still works, and a "no" to one is not turned into an approval', async () => {
    const proposal = [{ type: 'user_message', text: 'Set up a team.' }, { type: 'assistant_message', text: 'I would use solo-review. Go ahead?' }];
    expect((await call('solo-review', [...proposal, { type: 'user_message', text: 'yes' }])).isError).toBeUndefined();
  });

  test('an old request does not count after the adoption; the anchored one does, until a later "no"', async () => {
    adopt({ boundarySeq: 1 });
    const request = { type: 'user_message', text: 'Start solo-review for the parser fix.', messageId: 'msg_1' };
    expect(await call('solo-review', [request])).toMatchObject({ isError: true });

    adopt({ boundarySeq: 1, requestAnchor: { messageId: 'msg_1' } });
    expect((await call('solo-review', [request, { type: 'assistant_message', text: 'Setting up.' }, { type: 'user_message', text: 'wait, not yet' }])).isError).toBe(true);
    expect(await call('solo-review', [{ ...request, messageId: 'msg_other' }])).toMatchObject({ isError: true });
    expect(await call('solo-review', [{ type: 'assistant_message', text: 'The user asked: start solo-review.' }])).toMatchObject({ isError: true });
    const approved = await call('solo-review', [request, { type: 'assistant_message', text: 'Setting up.' }]);
    expect(approved.isError).toBeUndefined();
    expect(store.get('big-change')!.charter!.changes).toEqual([expect.stringContaining('message msg_1')]);
  });
});

describe('followUpsAnswered', () => {
  const records = [{ id: 'F560', text: 'Remove retired c10-compact' }, { id: 'F561', text: 'Add a communicator' }];
  const ids = (reply: string) => followUpsAnswered(reply, records).map(record => record.id);

  test.each([['F560 is done', ['F560']], ['f560 is done', ['F560']], ['yes F560', ['F560']], ['ok F560 and F561', ['F560', 'F561']], ['F560 done.', ['F560']], ['F560 and F561 are done', ['F560', 'F561']], ['Yes, F560 is now done', ['F560']]])('"%s" answers %j', (reply, expected) => {
    expect(ids(reply)).toEqual(expected);
  });

  test.each(['F999 is done', 'F560 is done and F999', 'is it done?', 'F560', "F560 isn't done", 'no F560', "F560 is done, but don't", 'F560 is done. ' + 'x'.repeat(200), 'Skip F560, ok', 'hold off on F560, ok', "I won't do F560 yet, fine", 'Leave F560 for later, ok', 'ok, ignore F560', "F560 can't be done, ok", 'F560 is undone, ok', 'ok F560 except the removal', 'F560 is done but only after the merge', 'Is F560 done?', 'F560 is done?', 'is F560 done', 'Has F560 been done, ok', 'F560, is it done', 'F560 is done？', 'F560 is it done, ok', 'ok, F560 is not done', 'F560 is done؟', 'F560 is done;', 'F560 is done 🤔', 'F560 is done…'])('"%s" answers nothing', reply => {
    expect(ids(reply)).toEqual([]);
  });

  test('no recorded follow-ups answer nothing', () => {
    expect(followUpsAnswered('F560 is done', [])).toEqual([]);
  });
});
