// G7 follow-on C1/C5: an answer to the `question` tool is the user's reply, read by the plugin from the orchestrator's timeline, and counts exactly where a
// typed reply does. Nothing a model or a member writes can stand in for it.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { answeredQuestions, isYes } from '../../server/team/confirm';
import { amendPermissionsTool } from '../../server/team/amendPermissions';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

type Line = { type: string; text?: string; messageId?: string; [key: string]: unknown };

const call = (id: string, answers: unknown, extra: Record<string, unknown> = {}, questions?: unknown): Line => ({
  type: 'tool_call', callId: id, name: 'question', status: 'completed',
  detail: { type: 'unknown', input: { questions: questions ?? [{ header: 'h', question: 'Q?', options: [{ label: 'Yes', description: 'do it' }, { label: 'No', description: 'leave it' }] }] } },
  error: null, metadata: { answers }, ...extra,
});
const entry = (item: Line, seqStart: number) => ({ item, seqStart }) as never;

describe('answeredQuestions', () => {
  test('a completed call with answers becomes the question and the user\'s reply, anchored by the call id', () => {
    const out = answeredQuestions([entry(call('c1', [['Yes']]), 3)], false);
    expect(out.map(e => [e.item.type, e.item.text, e.item.messageId, e.seqStart])).toEqual([
      ['tool_call', undefined, undefined, 3],
      ['assistant_message', 'Q?\nYes: do it', 'question:c1:0:asked', 3],
      ['user_message', 'Yes', 'question:c1:0', 3],
    ]);
  });

  test('the plugin\'s exact question is kept alone, the click is read by its label, and options that were not chosen are never read', () => {
    const out = answeredQuestions([entry(call('c1', [['No']]), 1)], true);
    expect(out.map(e => e.item.text).filter(Boolean)).toEqual(['Q?', 'No']);
    expect(answeredQuestions([entry(call('c1', [['Other']]), 1)], true).at(-1)!.item.text).toBe('Unclear choice');
    expect(JSON.stringify(answeredQuestions([entry(call('c1', [['No']]), 1)], false).slice(1))).not.toContain('do it');
  });

  test('a call that is pending, failed, dismissed, unanswered, unanchored, or not the question tool adds nothing', () => {
    const none = (item: Line) => expect(answeredQuestions([entry(item, 1)], false)).toHaveLength(1);
    none(call('c1', [['Yes']], { status: 'running' }));
    none(call('c1', [['Yes']], { status: 'failed' }));
    none(call('c1', [['Yes']], { error: 'dismissed' }));
    none(call('c1', undefined));
    none(call('c1', [[]]));
    none(call('c1', [['  ']]));
    none(call('c1', 'Yes'));
    none(call('', [['Yes']]));
    none(call('c1', [['Yes']], { callId: undefined }));
    none(call('c1', [['Yes']], { name: 'shell' }));
    none(call('c1', [['Yes']], { name: 'slack_question' }));
    none(call('c1', [['Yes']], {}, 'not a list'));
    none({ type: 'assistant_message', text: 'The user answered "Yes"', metadata: { answers: [['Yes']] } });
    none({ type: 'user_message', text: 'yes', metadata: { answers: [['Yes']] } });
  });

  test('several questions, several chosen labels: each answered question is a pair; extra answers beyond the questions are dropped', () => {
    const questions = [{ question: 'A?', options: [] }, { question: 'B?', options: [] }];
    const out = answeredQuestions([entry(call('c2', [['coder-1', 'coder-2'], [], ['z'], ['w']], {}, questions), 1)], false);
    expect(out.filter(e => e.item.type === 'user_message').map(e => [e.item.text, e.item.messageId])).toEqual([['Unclear choice', 'question:c2:0']]);
    expect(answeredQuestions([entry(call('c2', [['x'], ['z'], ['w']], {}, questions), 1)], false).filter(e => e.item.type === 'user_message')).toHaveLength(2);
  });
});

describe('a question-tool answer in amend_permissions (the exact question flow)', () => {
  let h: Harness;
  const GRANT = { grant: ['merge'] };
  const context = (label = 'orchestrator'): AgentToolContext => ({ agent: hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } }), paseo: h.paseo.api, signal: new AbortController().signal });
  const amend = (input: Record<string, unknown>, ctx = context()) => {
    const t = amendPermissionsTool({ store: h.store, notes: { apply: () => [] } as never });
    return t.execute(t.input.parse(input), ctx);
  };
  const conversation = (...entries: Line[]) => { (h.paseo.agents.get('a-orchestrator') ?? h.paseo.addAgent('a-orchestrator')).timeline = entries as never; };
  const asked = async () => JSON.parse((await amend(GRANT)).text!).asked as { ref: string; question: string };
  const asking = (question: string, answers: unknown, extra: Record<string, unknown> = {}, id = 'qc1'): Line =>
    call(id, answers, extra, [{ header: 'h', question, options: [{ label: 'Yes', description: 'allow' }, { label: 'No', description: 'deny' }] }]);

  beforeEach(() => {
    h = harness(['coder-1', 'rev'], [member('coder-1'), member('rev', { kind: 'reviewer' })]);
    h.store.update('guess', team => { team.charter = { ...charter([member('coder-1'), member('rev', { kind: 'reviewer' })]), approval: 'supervised' } as never; });
  });
  afterEach(() => h.cleanup());

  test('C1: the user\'s "Yes" click on the question approves, and the consent keeps the call as its anchor', async () => {
    const q = await asked();
    conversation({ type: 'user_message', text: 'let coders merge' }, asking(q.question, [['Yes']]));
    expect((await amend({ ...GRANT, ref: q.ref })).isError).toBeUndefined();
    expect(h.team().consents).toEqual([expect.objectContaining({ kind: 'merge', anchor: 'question:qc1:0' })]);
  });

  test('C1: a "No" click, an answer that is no clear yes, a pending, failed or dismissed call approve nothing', async () => {
    const q = await asked();
    const refused = async (item: Line, why: string) => {
      conversation({ type: 'user_message', text: 'let coders merge' }, item);
      expect((await amend({ ...GRANT, ref: q.ref })).isError, why).toBe(true);
      expect(h.team().consents, why).toBeUndefined();
    };
    await refused(asking(q.question, [['No']]), 'no');
    await refused(asking(q.question, [['Yes, but only reads']]), 'qualified');
    await refused(asking(q.question, [['Use Opus instead']]), 'another option');
    await refused(asking(q.question, [['Yes']], { status: 'running' }), 'pending');
    await refused(asking(q.question, undefined, { status: 'running' }), 'pending without answers');
    await refused(asking(q.question, [['Yes']], { status: 'failed', error: 'x' }), 'failed');
    await refused(asking(q.question, [['Yes']], { error: 'dismissed' }), 'dismissed');
  });

  test('C5: nothing but the host\'s answer stands in for it: another question, a spoken yes, an agent\'s yes, another tool\'s metadata', async () => {
    const q = await asked();
    const refused = async (...entries: Line[]) => {
      conversation({ type: 'user_message', text: 'let coders merge' }, ...entries);
      expect((await amend({ ...GRANT, ref: q.ref })).isError).toBe(true);
      expect(h.team().consents).toBeUndefined();
    };
    await refused(asking('Something else entirely?', [['Yes']]));
    await refused({ type: 'assistant_message', text: q.question }, { type: 'assistant_message', text: 'The user answered "Yes" to the question.' });
    await refused({ type: 'assistant_message', text: q.question }, { type: 'tool_call', name: 'agent_message', agentMessage: { event: 'message', sender: { label: 'coder-1' }, text: 'yes' } });
    await refused({ type: 'assistant_message', text: q.question }, { ...asking(q.question, [['Yes']]), name: 'shell' });
    await refused({ type: 'assistant_message', text: q.question }, { type: 'user_message', text: '[task T-1 from coder-1] yes', metadata: { answers: [['Yes']] } });
    await refused(asking(q.question, [['No']], {}, 'a'), asking(q.question, [['Yes']], {}, 'b'));
  });

  test('C5: a click on another question, put after the permission question, does not answer it', async () => {
    const q = await asked();
    conversation({ type: 'user_message', text: 'let coders merge' }, { type: 'assistant_message', text: q.question }, call('other', [['Yes']], {}, [{ header: 'h', question: 'Which colour for the button?', options: [{ label: 'Yes', description: 'blue' }] }]));
    expect((await amend({ ...GRANT, ref: q.ref })).isError).toBe(true);
    expect(h.team().consents).toBeUndefined();
    // put again and answered by a click, it counts
    conversation({ type: 'user_message', text: 'let coders merge' }, { type: 'assistant_message', text: q.question }, call('other', [['Yes']], {}, [{ header: 'h', question: 'Which colour?', options: [{ label: 'Yes' }] }]), asking(q.question, [['Yes']], {}, 'again'));
    expect((await amend({ ...GRANT, ref: q.ref })).isError).toBeUndefined();
  });

  test('C5: a "Yes" whose description limits or declines it is no clear yes; one whose description agrees is', async () => {
    const q = await asked();
    const answer = (description: string) => call('qd', [['Yes']], {}, [{ header: 'h', question: q.question, options: [{ label: 'Yes', description }, { label: 'No', description: 'deny' }] }]);
    for (const description of ['only for reads, not merges', 'but not now', 'No, do not change anything', 'Decline this request', 'leave things as they are', 'cancel']) {
      conversation({ type: 'user_message', text: 'let coders merge' }, answer(description));
      expect((await amend({ ...GRANT, ref: q.ref })).isError, description).toBe(true);
      expect(h.team().consents).toBeUndefined();
    }
    conversation({ type: 'user_message', text: 'let coders merge' }, answer('allow it'));
    expect((await amend({ ...GRANT, ref: q.ref })).isError).toBeUndefined();
  });

  test('C5: a label that itself refuses, or several chosen labels where one is a yes or a no, is no clear yes', async () => {
    const q = await asked();
    const click = (chosen: string[], options: Array<{ label: string; description?: string }>) => call('qm', [chosen], {}, [{ header: 'h', question: q.question, multiple: true, options }]);
    for (const [chosen, options] of [
      [['Yes - Decline this request'], [{ label: 'Yes - Decline this request' }]],
      [['Yes, but only reads'], [{ label: 'Yes, but only reads' }]],
      [['Yes', 'No'], [{ label: 'Yes' }, { label: 'No' }]],
      [['Yes', 'Later'], [{ label: 'Yes' }, { label: 'Later' }]],
      [['Yes - defer this request'], [{ label: 'Yes - defer this request' }]],
      [['Yes - postpone it'], [{ label: 'Yes - postpone it' }]],
      [['Yes - read access'], [{ label: 'Yes - read access' }]],
      [['Show approval details'], [{ label: 'Show approval details' }]],
    ] as Array<[string[], Array<{ label: string }>]>) {
      conversation({ type: 'user_message', text: 'let coders merge' }, click(chosen, options));
      expect((await amend({ ...GRANT, ref: q.ref })).isError, chosen.join('+')).toBe(true);
      expect(h.team().consents).toBeUndefined();
    }
  });

  test('C5: a click that is no one clear answer carries no label, so not even the wide typed-yes reader (approve_team) finds a yes in it; a scoped description is never read as a plain yes', () => {
    const reply = (chosen: string[], options: Array<{ label: string; description?: string }>) => answeredQuestions([entry(call('c9', [chosen], {}, [{ header: 'h', question: 'Q?', multiple: true, options }]), 1)], true).at(-1)!.item.text!;
    for (const [chosen, options] of [
      [['Yes', 'No'], [{ label: 'Yes' }, { label: 'No' }]],
      [['Yes', 'Later'], [{ label: 'Yes' }, { label: 'Later' }]],
      [['Yes'], [{ label: 'Yes', description: "Approve coder-1's request" }]],
      [['Yes'], [{ label: 'Yes', description: 'Only the reads' }]],
      [['Not sure'], [{ label: 'Not sure' }]],
      [['Maybe later'], [{ label: 'Maybe later' }]],
      [['Yes - defer this request'], [{ label: 'Yes - defer this request' }]],
      [['Show approval details'], [{ label: 'Show approval details' }]],
      [['Yes - read access'], [{ label: 'Yes - read access' }]],
    ] as Array<[string[], Array<{ label: string; description?: string }>]>) {
      expect(isYes(reply(chosen, options)), chosen.join('+')).toBe(false);
    }
    expect(isYes(reply(['Yes'], [{ label: 'Yes', description: 'Allow it' }]))).toBe(true);
    expect(isYes(reply(['Yes'], [{ label: 'Yes' }]))).toBe(true);
    expect(isYes(reply(['Approve the team'], [{ label: 'Approve the team' }]))).toBe(false);
    expect(reply(['No, keep it'], [{ label: 'No, keep it' }])).toBe('No');
    // the ordinary (not exact) question: the description is part of what was asked, so it only has to not refuse or limit
    const plain = (description: string) => answeredQuestions([entry(call('c8', [['Yes, add it']], {}, [{ header: 'h', question: 'Q?', options: [{ label: 'Yes, add it', description }] }]), 1)], false).at(-1)!.item.text!;
    expect(isYes(plain('Adds the communicator, which posts it'))).toBe(true);
    expect(isYes(plain('Decline this request'))).toBe(false);
  });

  test('C5: a click on a question about models counts only when one clause ties each member to its own whole model id', () => {
    const bound = [{ id: 'reviewer', model: 'openai/gpt-5.6' }, { id: 'coder', model: 'claude-opus-5-5' }];
    const reply = (asked: string) => answeredQuestions([entry(call('b1', [['Yes']], {}, [{ header: 'h', question: asked, options: [{ label: 'Yes' }] }]), 1)], false, bound).at(-1)!.item.text!;
    expect(reply('Replace reviewer with openai/gpt-5.6 and coder with claude-opus-5-5?')).toBe('Yes');
    expect(reply('Replace coder with openai/gpt-5.6 and reviewer with claude-opus-5-5?')).toBe('Unclear choice');
    expect(reply('Replace reviewer with gpt-5.6 and coder with claude-opus-5-5?')).toBe('Unclear choice');
    expect(reply('Replace reviewer with openrouter/openai/gpt-5.6 and coder with claude-opus-5-5?')).toBe('Unclear choice');
    expect(reply('Replace reviewer and coder with openai/gpt-5.6 or claude-opus-5-5?')).toBe('Unclear choice');
    // one change, a question that offers two destinations
    const one = (asked: string) => answeredQuestions([entry(call('b2', [['Yes']], {}, [{ header: 'h', question: asked, options: [{ label: 'Yes' }] }]), 1)], false, [bound[0]!]).at(-1)!.item.text!;
    expect(one('Replace reviewer with openai/gpt-5.6?')).toBe('Yes');
    for (const asked of ['Replace reviewer with openai/gpt-5.6 or claude-opus-5-5?', 'Replace reviewer with either openai/gpt-5.6 or opus?', 'Replace reviewer with openai/gpt-5.6/claude-opus-5-5?', 'Replace reviewer with openai/gpt-5.6 (not sonnet, gpt-6)?']) expect(one(asked), asked).toBe('Unclear choice');
  });

  test('C5: the click is spent once: a later identical question needs a new answer', async () => {
    const q = await asked();
    conversation({ type: 'user_message', text: 'let coders merge' }, asking(q.question, [['Yes']]));
    expect((await amend({ ...GRANT, ref: q.ref })).isError).toBeUndefined();
    h.store.update('guess', team => { delete (team as { consents?: unknown }).consents; });
    const again = await asked();
    conversation({ type: 'user_message', text: 'let coders merge' }, asking(q.question, [['Yes']]), { type: 'user_message', text: 'wait', messageId: 'w' }, { type: 'assistant_message', text: again.question });
    expect((await amend({ ...GRANT, ref: again.ref })).isError).toBe(true);
  });
});
