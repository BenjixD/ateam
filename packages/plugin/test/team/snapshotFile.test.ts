// snapshot.json (docs/snapshot.md): the writer, the types, the strict schema and the documented field table cannot drift apart, and
// the PRs in it come only from the team's own records.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { z } from 'zod';
import type { AgentUsage } from '../../server/metrics';
import { countedUsd, localDay, spendOf } from '../../server/metrics/spend';
import { TeamNotes, TeamState } from '../../server/team/teamState';
import { permissionNotice } from '../../server/team/permissions';
import { SNAPSHOT_FILE, readSnapshotFile, type SnapshotFile } from '../../server/team/snapshotFile';
import { snapshotSchema } from '../../server/team/snapshotSchema';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let notes: TeamNotes;
let state: TeamState;
let clock: number;
let waiting: string[];
let usage: Record<string, AgentUsage>;

const PR = 'https://github.com/o/r/pull/28';
const OTHER = 'https://github.com/o/r/pull/29';
const STRAY = 'https://github.com/o/r/pull/77';
const DOC = join(__dirname, '../../../../docs/snapshot.md');

const SPEC = [
  'Spec G1 v2 (approved; C2 user)',
  'Directive: "Show me goals', '', 'and a popup for each" then: "in the dialog"',
  'Why: see the team without asking -> know what it aims at.',
  'Outcome: a Goals section. Signal: open the sidebar.',
  'Criteria:',
  'C1 [signal; approved] the snapshot lists the goals with a status; met; how: the drift test.',
  'C2 [human; user "a list of goals"] a Goals section lists them, and a click expands one to its criteria with a very long sentence that goes on and on past the cap of one hundred and twenty characters.',
  'C3 [grader | draft] only this team.',
  'C4 the sidebar reads goals from snapshot.json only.',
  'Not: no goal editing; no PROJECT.md parsing. Horizon: ongoing. Review: PRs. Alternatives: (a) a dropdown; (b) a tab.',
  'Assumed: a goal stays on record when done.',
].join('\n');
const tokens = { input: 5000, output: 80000, reasoning: 10, cacheRead: 1_100_000, cacheWrite: 40_000, cost: 3.2 };

beforeEach(() => {
  clock = Date.parse('2026-12-17T10:00:00.000Z');
  waiting = [];
  usage = {
    coder: { agentId: 'a-coder', turns: 12, activeMs: 600_000, toolCalls: 80, tokens, gaps: { unread: 1 } },
    orchestrator: { agentId: 'a-orchestrator', turns: 30, activeMs: 1_200_000, toolCalls: 200, unrecordedTurns: 1, tokens: { ...tokens, cost: 1.1 } },
  };
  h = harness(['coder', 'reviewer'], [member('coder', { worktree: true }), member('reviewer', { checks: ['coder'] }), member('communicator', { state: 'planned', start: 'on-demand' })], { service: { now: () => clock } });
  h.paseo.addAgent('a-coder');
  h.paseo.addAgent('a-reviewer');
  h.paseo.addAgent('a-orchestrator', { sessionId: 'ses_123' });
  const team = h.team();
  team.orchestrator = { sessionId: 'ses_123', agentId: team.members.find(m => m.label === 'orchestrator')!.agentId, serverId: 'srv_1', adoptedAt: '2026-12-17T08:00:00.000Z', boundarySeq: 0 };
  team.members.find(m => m.label === 'coder')!.worktree = { path: '/wt/coder', branch: 'coder/snap', repo: '/repo' };
  team.members.find(m => m.label === 'coder')!.paneSessionId = 'w0t1p0:ABCD';
  team.project = {
    goals: [{ id: 'G1', text: 'Ship the sidebar. Budget: $40' }, { id: 'G2', text: 'Later' }, { id: 'G3', text: 'G3: Old clean-up of the panes, finished last week. More words.', status: 'done', doneAt: '2026-12-16T10:00:00.000Z' }],
    outcomes: [],
    goalFiles: {
      G1: {
        spec: { text: SPEC, version: 2, updatedAt: '2026-12-17T08:00:00.000Z', log: [] },
        ascertained: {
          text: 'A list of goals in the sidebar', implied: ['read-only dialog'], version: 3, updatedAt: '2026-12-17T09:30:00.000Z',
          revisions: [
            { version: 1, at: '2026-12-17T08:00:00.000Z', kind: 'climb', note: 'first draft' },
            { version: 2, at: '2026-12-17T09:00:00.000Z', kind: 'answer', ref: 'Q3', note: 'settled' },
            { version: 3, at: '2026-12-17T09:30:00.000Z', kind: 'user', quote: 'a click opens it', note: 'undo' },
          ],
        },
        ascertainedPending: { text: 'Goals beside the team, read-only', implied: ['no editing'], kind: 'user', ref: 'Q3', quote: 'just a view', proposedAt: '2026-12-17T09:45:00.000Z', version: 4, question: 'Ascertained directive question. Goal: G1. (ref ab12cd34)', askRef: 'ab12cd34' },
        questions: [
          { id: 'Q1', key: 'other', qid: 'other:a', text: 'Can a failed run lose work?', proposed: 'No', cost: 'high', needAt: 'T-12', status: 'asked', createdAt: '2026-12-17T08:00:00.000Z' },
          { id: 'Q2', key: 'other', qid: 'other:b', text: 'Who uses it?', proposed: 'Us', cost: 'low', status: 'open', createdAt: '2026-12-17T08:00:00.000Z' },
          { id: 'Q3', key: 'other', qid: 'other:c', text: 'Settled', proposed: 'x', cost: 'low', status: 'answered', answer: 'x it is', createdAt: '2026-12-17T08:00:00.000Z' },
        ],
      },
    },
  };
  h.store.save(team);
  notes = new TeamNotes(id => h.store.folder(id), () => new Date(clock).toISOString());
  state = new TeamState({ store: h.store, tasks: h.service, notes, notices: { pending: () => waiting }, metrics: { agent: (_t, label) => usage[label], task: () => undefined }, now: () => clock });
  h.paseo.agents.get('a-coder')!.status = 'running';
});
afterEach(() => h?.cleanup());

const build = async (): Promise<SnapshotFile> => state.fileOf(h.team(), await state.snapshot(h.paseo.api, h.team()));
const file = () => join(h.store.folder('guess'), SNAPSHOT_FILE);

/** Makes the team always-on (a $20 daily budget counting every turn, since two days ago) and writes its metrics journal: turns today, one yesterday, one unpriced. */
function alwaysOnWithTurns(counts: 'all' | 'autonomous' = 'all'): string {
  // Local noon of the day, so the turns of the last hours are on the same local day in every time zone.
  clock = new Date(new Date(clock).getFullYear(), new Date(clock).getMonth(), new Date(clock).getDate(), 12).getTime();
  const team = h.team();
  team.alwaysOn = { dailyBudget: 20, since: '2026-12-15T00:00:00.000Z', budgetCounts: counts };
  h.store.save(team);
  const at = (hoursAgo: number) => new Date(clock - hoursAgo * 3_600_000).toISOString();
  const turn = (key: string, hoursAgo: number, trigger: string, cost?: number) => JSON.stringify({ k: 'turn', key, label: 'orchestrator', at: at(hoursAgo), trigger, tokens: { input: 10, ...(cost === undefined ? {} : { cost }) } });
  const text = [turn('t1', 1, 'schedule', 2.5), turn('t2', 0.5, 'user', 1.25), turn('t3', 0.2, 'schedule'), turn('yesterday', 30, 'schedule', 10)].join('\n') + '\n';
  mkdirSync(h.store.folder('guess'), { recursive: true });
  writeFileSync(join(h.store.folder('guess'), 'metrics.jsonl'), text);
  return text;
}

/** Every field path a zod schema allows, as the doc's table writes them: `members[].task.id`. */
function paths(schema: z.ZodType, prefix = ''): string[] {
  const node = schema as unknown as { shape?: Record<string, z.ZodType>; element?: z.ZodType; unwrap?: () => z.ZodType; _zod: { def: { type: string } } };
  const type = node._zod.def.type;
  if (type === 'optional') return paths(node.unwrap!(), prefix);
  if (type === 'array') return paths(node.element!, `${prefix}[]`);
  if (type !== 'object') return [];
  return Object.entries(node.shape!).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return [path, ...paths(child, path)];
  });
}

/** The paths a JSON value uses, in the same form. */
function used(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap(item => used(item, `${prefix}[]`)))];
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, child]) => { const path = prefix ? `${prefix}.${key}` : key; return [path, ...used(child, path)]; });
  return [];
}

describe('snapshot.json: schema and writer cannot drift', () => {
  beforeEach(async () => {
    const [{ taskId }] = (await h.call('orchestrator', 'task_send', { to: 'coder', message: 'Build the snapshot\nmore' })).json;
    await h.call('coder', 'task_update', { taskId, state: 'working', message: 'on it', artifacts: [{ name: 'pr', url: PR }] });
    notes.apply('guess', { decisions: { add: ['which model?', { text: 'merge first?', needsUser: true }] }, followUps: { add: [{ text: 'rebase', for: 'coder' }, { text: 'look at it', for: 'user' }] }, mergeOrder: ['#28'] });
    waiting = [permissionNotice('reviewer', { id: 'r1', provider: 'opencode', name: 'bash', kind: 'tool', title: 'bash', input: { command: 'git push --force' } } as never, { reason: 'a force push' } as never)];
    h.paseo.agents.get('a-coder')!.status = 'running';
    alwaysOnWithTurns();
  });

  test('the writer\'s output is exactly what the strict schema describes, and uses every field the schema has', async () => {
    const snapshot = await build();
    const parsed = snapshotSchema.safeParse(snapshot);
    expect(parsed.error?.issues).toBeUndefined();
    const used_ = used(snapshot);
    const missing = paths(snapshotSchema).filter(path => !used_.includes(path));
    expect(missing).toEqual([]);
    expect(snapshot).toMatchObject({
      schema: 1,
      generatedAt: new Date(clock).toISOString(),
      team: { id: 'guess', orchestratorSessionId: 'ses_123' },
      mergeOrder: ['#28'],
      cost: { totalUsd: 4.3, budget: { usd: 40, goal: 'G1' }, orchestrator: { label: 'orchestrator', usd: 1.1 }, members: [{ label: 'coder', usd: 3.2, partial: true }], today: { day: localDay(clock), usd: 3.75, budgetUsd: 20, counts: 'all', lowerBound: true } },
    });
  });

  test('a field the schema does not know, or a missing one, fails: the strict schema is what keeps the writer honest', async () => {
    const snapshot = await build();
    expect(snapshotSchema.safeParse({ ...snapshot, extra: 1 }).success).toBe(false);
    expect(snapshotSchema.safeParse({ ...snapshot, members: [{ ...snapshot.members[0], surprise: true }] }).success).toBe(false);
    const { mergeOrder: _gone, ...without } = snapshot;
    expect(snapshotSchema.safeParse(without).success).toBe(false);
    expect(snapshotSchema.safeParse({ ...snapshot, schema: 2 }).success).toBe(false);
  });

  test('docs/snapshot.md documents exactly the fields of the schema, and its example is valid', () => {
    const text = readFileSync(DOC, 'utf8');
    const documented = [...text.matchAll(/^\| `([^`]+)` \|/gm)].map(m => m[1]).sort();
    expect(documented).toEqual([...new Set(paths(snapshotSchema))].sort());
    const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)![1]);
    expect(snapshotSchema.safeParse(example).error?.issues).toBeUndefined();
    expect(used(example).sort()).toEqual([...new Set(paths(snapshotSchema))].sort());
  });

  test('a reader that finds another schema, or no JSON, is told so and takes nothing', async () => {
    expect(readSnapshotFile(JSON.stringify(await build())).ok).toBe(true);
    expect(readSnapshotFile('{"schema":2,"members":[]}')).toEqual({ ok: false, reason: 'unsupported', schema: 2 });
    expect(readSnapshotFile('{ nope')).toEqual({ ok: false, reason: 'unreadable' });
    expect(readSnapshotFile('[]')).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('snapshot.json: what it holds', () => {
  test('needsYou holds only what waits on the user: a permission, a decision or follow-up marked for the user, a queued or asked question; the team\'s own records are in teamRecords (C7)', async () => {
    notes.apply('guess', { decisions: { add: ['standing rule: no force pushes', { text: 'Merge #50 first?', needsUser: true }, { text: 'a choice made', needsUser: false }] }, followUps: { add: [{ text: 'rebase', for: 'coder' }, { text: 'internal, for no one' }, { text: 'tell me when it looks right', for: 'user' }] } });
    notes.apply('guess', { decisions: { resolve: ['D3'] } });
    waiting = [permissionNotice('reviewer', { id: 'r1', provider: 'opencode', name: 'bash', kind: 'tool', title: 'bash', input: { command: 'rm -rf x' } } as never, { reason: 'destructive' } as never), '[team coder] did not retire cleanly'];
    const { needsYou, teamRecords } = await build();
    expect(needsYou.permissions).toEqual([{ member: 'reviewer', text: expect.stringMatching(/^reviewer: bash: rm -rf x$/) }]);
    expect(needsYou.decisions).toEqual([{ id: 'D2', text: 'Merge #50 first?', at: expect.any(String) }]);
    expect(needsYou.followUps).toEqual([{ id: 'F6', text: 'tell me when it looks right', for: 'user', at: expect.any(String) }]);
    expect(needsYou.questions.map(q => `${q.goal}/${q.id} ${q.status}`)).toEqual(['G1/Q1 asked', 'G1/Q2 open']);
    expect(teamRecords.decisions.map(d => d.id)).toEqual(['D1']);
    expect(teamRecords.followUps.map(f => `${f.id}${f.for ? ` for ${f.for}` : ''}`)).toEqual(['F4 for coder', 'F5']);
    const everyone = [...needsYou.decisions, ...teamRecords.decisions, ...needsYou.followUps, ...teamRecords.followUps].map(r => r.id).sort();
    expect(everyone).toEqual(['D1', 'D2', 'F4', 'F5', 'F6']);
  });

  test('an approval recorded as a decision stays in teamRecords, and a second team\'s records are in nobody else\'s snapshot (C7)', async () => {
    const other = { ...structuredClone(h.team()), id: 'other', name: 'Other team', orchestrator: undefined, project: undefined };
    h.store.save(other);
    notes.apply('other', { decisions: { add: ['Team approved: feature-team with researcher starting now', { text: 'Ship the other thing?', needsUser: true }] }, followUps: { add: [{ text: 'other follow-up', for: 'user' }] } });
    notes.apply('guess', { decisions: { add: ['Team approved: feature-team with reviewers starting now'] } });
    const mine = await build();
    const theirs = state.fileOf(h.store.get('other')!, await state.snapshot(h.paseo.api, h.store.get('other')!));
    expect(mine.team.id).toBe('guess');
    expect(mine.needsYou.decisions).toEqual([]);
    expect(mine.needsYou.followUps).toEqual([]);
    expect(mine.teamRecords.decisions.map(d => d.text)).toEqual(['Team approved: feature-team with reviewers starting now']);
    expect(JSON.stringify(mine)).not.toContain('researcher');
    expect(JSON.stringify(mine)).not.toContain('Ship the other thing');
    expect(theirs.team.id).toBe('other');
    expect(theirs.needsYou.decisions.map(d => d.text)).toEqual(['Ship the other thing?']);
    expect(theirs.teamRecords.decisions.map(d => d.text)).toEqual(['Team approved: feature-team with researcher starting now']);
    expect(JSON.stringify(theirs)).not.toContain('reviewers starting');
  });

  test('a member on another host names no pane: its pane is a snapshot, so every click asks the plugin for a fresh one', async () => {
    h.store.update('guess', team => {
      Object.assign(team.members.find(m => m.label === 'coder')!, { serverId: 'srv_remote', host: 'mac-mini', paneSessionId: 'w0t1p9:SNAP' });
    });
    const members = (await build()).members;
    expect(members.find(m => m.label === 'coder')!.paneSessionId).toBeUndefined();
    expect(members.find(m => m.label === 'reviewer')).toBeDefined();
  });

  test('each team\'s snapshot.json is written in its own folder from its own records', async () => {
    h.store.save({ ...structuredClone(h.team()), id: 'other', name: 'Other team', orchestrator: undefined, project: undefined });
    notes.apply('other', { decisions: { add: ['only the other team'] } });
    notes.apply('guess', { decisions: { add: ['only this team'] } });
    for (const id of ['guess', 'other']) { state.touch(h.paseo.api, id); await state.writeNow(id); }
    const read = (id: string) => JSON.parse(readFileSync(join(h.store.folder(id), SNAPSHOT_FILE), 'utf8'));
    expect(read('guess')).toMatchObject({ team: { id: 'guess' }, teamRecords: { decisions: [{ text: 'only this team' }] } });
    expect(read('other')).toMatchObject({ team: { id: 'other' }, teamRecords: { decisions: [{ text: 'only the other team' }] } });
  });

  test('goals: status, spec version and state, and criteria from the spec; a goal without a spec has none; a done goal keeps its record, with the time (C6)', async () => {
    const { goals } = await build();
    expect(goals.map(g => `${g.id} ${g.status}`)).toEqual(['G1 active', 'G2 active', 'G3 done']);
    expect(goals[0]).toMatchObject({ id: 'G1', title: 'Ship the sidebar.', specVersion: 2, specState: 'approved' });
    expect(goals[0].doneAt).toBeUndefined();
    expect(goals[0].criteria.map(c => [c.id, c.kind, c.by])).toEqual([['C1', 'signal', 'approved'], ['C2', 'human', 'user'], ['C3', 'grader', 'draft']]);
    expect(goals[0].criteria[0]).toEqual({ id: 'C1', kind: 'signal', by: 'approved', text: 'the snapshot lists the goals with a status; met', how: 'the drift test', status: 'met' });
    expect(goals[0].criteria[1].text).toMatch(/^a Goals section lists them, .* one hundred and twenty characters$/);
    expect(goals[0].criteria[1].quote).toBe('a list of goals');
    expect(goals[1]).toEqual({ id: 'G2', text: 'Later', title: 'Later', status: 'active', criteria: [], questions: [] });
    expect(goals[2]).toMatchObject({ id: 'G3', title: 'Old clean-up of the panes, finished last week.', status: 'done', doneAt: '2026-12-16T10:00:00.000Z', criteria: [] });
    expect(goals[2].spec).toBeUndefined();
  });

  test('goals: the ascertained directive and the source of each version ride beside the verbatim directive; a goal without one has none', async () => {
    const { goals } = await build();
    expect(goals[0]!.ascertained).toEqual({
      version: 3, text: 'A list of goals in the sidebar', implied: ['read-only dialog'],
      revisions: [
        { version: 1, at: '2026-12-17T08:00:00.000Z', kind: 'climb', note: 'first draft' },
        { version: 2, at: '2026-12-17T09:00:00.000Z', kind: 'answer', ref: 'Q3', note: 'settled' },
        { version: 3, at: '2026-12-17T09:30:00.000Z', kind: 'user', quote: 'a click opens it', note: 'undo' },
      ],
    });
    expect(goals[0]!.spec!.directive).toBe('"Show me goals\n\nand a popup for each" then: "in the dialog"');
    expect(goals[0]!.ascertainedPending).toEqual({ text: 'Goals beside the team, read-only', implied: ['no editing'], kind: 'user', ref: 'Q3', quote: 'just a view', at: '2026-12-17T09:45:00.000Z' });
    expect(goals[1]!.ascertained).toBeUndefined();
    expect(goals[1]!.ascertainedPending).toBeUndefined();
  });

  test('goals: the spec\'s sections and the question queue are there for the goal\'s dialog (C6)', async () => {
    const [g1] = (await build()).goals;
    expect(g1!.spec).toEqual({
      directive: '"Show me goals\n\nand a popup for each" then: "in the dialog"',
      why: 'see the team without asking -> know what it aims at',
      outcome: 'a Goals section',
      signal: 'open the sidebar',
      not: 'no goal editing; no PROJECT.md parsing',
      horizon: 'ongoing',
      review: 'PRs',
      alternatives: '(a) a dropdown; (b) a tab',
      assumed: 'a goal stays on record when done',
    });
    expect(g1!.questions.map(q => `${q.id} ${q.status}${q.answer ? ` ${q.answer}` : ''}`)).toEqual(['Q1 asked', 'Q2 open', 'Q3 answered x it is']);
    expect(g1!.questions[0]).toEqual({ id: 'Q1', key: 'other', text: 'Can a failed run lose work?', proposed: 'No', status: 'asked' });
  });

  test('goals: the real spec of G6 (v7: a directive of several messages with blank lines, 7 criteria) is whole in the snapshot, which stays small (C6)', async () => {
    const team = h.team();
    const text = readFileSync(join(__dirname, '../fixtures/specs/G6-sidebar-v7.txt'), 'utf8');
    team.project!.goals[0] = { id: 'G6', text: 'G6: an agent-teams sidebar' };
    team.project!.goalFiles = { G6: { spec: { text, version: 7, updatedAt: '2026-12-17T08:00:00.000Z', log: [] }, questions: [{ id: 'Q1', key: 'scale', qid: 'scale', text: 'How big?', proposed: 'small', cost: 'low', status: 'answered', answer: 'small', createdAt: '2026-12-17T08:00:00.000Z' }] } };
    h.store.save(team);
    const g6 = (await build()).goals[0]!;
    expect(g6).toMatchObject({ id: 'G6', specVersion: 7, specState: 'approved' });
    expect(g6.criteria.map(c => `${c.id} ${c.kind}/${c.by}`)).toEqual(['C1 human/user', 'C2 human/user', 'C3 grader/approved', 'C4 grader/approved', 'C5 grader/approved', 'C6 human/user', 'C7 human/user']);
    const directive = g6.spec!.directive!;
    expect(directive).toContain('I wonder if its possible to augment it');
    expect(directive).toContain('"D1: Team approved: feature-team with researcher starting now"');
    expect(directive).toContain('"itd be great if we have a list of "goals" as well in the sidebar.');
    expect(directive).toContain('instead of a dropdown for goals, can I click on each goal and it opens like a popup window in opencode that fully describes the goal?');
    expect(directive.length).toBeLessThan(4000);
    expect(g6.spec).toMatchObject({ horizon: 'ongoing', review: expect.stringMatching(/^PRs, approved by both reviewers/), assumed: expect.stringMatching(/^the OpenCode TUI plugin API offers a dialog/) });
    expect(g6.spec!.why).toMatch(/ -> .* -> /);
    expect(g6.spec!.not).toMatch(/^no posting outside the team; no live pane output; /);
    expect(g6.criteria.map(c => c.status)).toEqual(['met', 'met', 'met', 'met', undefined, undefined, undefined]);
    expect(g6.criteria[5]).toMatchObject({ quote: expect.stringMatching(/^click on each goal and it opens like a popup window/), how: 'render test of the dialog, then the user\'s look' });
    expect(g6.questions).toEqual([{ id: 'Q1', key: 'scale', text: 'How big?', proposed: 'small', status: 'answered', answer: 'small' }]);
    expect(JSON.stringify(g6).length).toBeLessThan(9000);
  });

  test('the questions of a done goal do not wait on the user, and its budget is not the budget', async () => {
    const team = h.team();
    team.project!.goals[0].status = 'done';
    h.store.save(team);
    const snapshot = await build();
    expect(snapshot.needsYou.questions).toEqual([]);
    expect(snapshot.cost.budget).toBeUndefined();
  });

  test('a team with only its own records has an empty needsYou', async () => {
    notes.apply('guess', { decisions: { add: ['a rule'] }, followUps: { add: [{ text: 'a task for coder', for: 'coder' }] } });
    const snapshot = await build();
    expect(snapshot.needsYou).toMatchObject({ permissions: [], decisions: [], followUps: [] });
    expect(snapshot.teamRecords).toMatchObject({ decisions: [{ id: 'D1' }], followUps: [{ id: 'F2', for: 'coder' }] });
  });

  test('cost is measured only: a member without a reading is absent, a lower bound says so, and no goal cap means no budget', async () => {
    const team = h.team();
    team.project!.goals[0].text = 'Ship it';
    delete team.project!.goalFiles!.G1.spec;
    h.store.save(team);
    usage.reviewer = { agentId: 'a-reviewer', turns: 2, activeMs: 5000, toolCalls: 3 };
    const { cost } = await build();
    expect(cost.budget).toBeUndefined();
    expect(cost.members.map(m => m.label)).toEqual(['coder', 'reviewer']);
    expect(cost.members[1]).toEqual({ label: 'reviewer', turns: 2, activeMs: 5000, toolCalls: 3 });
    expect(cost.members[0]).toMatchObject({ partial: true });
    expect(cost.totalUsd).toBeCloseTo(4.3);
    usage = {};
    expect((await build()).cost).toEqual({ members: [] });
  });

  test('an always-on team\'s today is the figure aoo status and the budget gate use: the counted spend of the local day since it went always-on, against its daily budget; a team that is not always-on has none (G7 sidebar)', async () => {
    expect((await build()).cost.today).toBeUndefined();
    const text = alwaysOnWithTurns();
    const figures = spendOf(text, { day: localDay(clock), since: '2026-12-15T00:00:00.000Z' });
    expect((await build()).cost.today).toEqual({ day: localDay(clock), usd: countedUsd(figures, 'all'), budgetUsd: 20, counts: 'all', lowerBound: true });
    expect(countedUsd(figures, 'all')).toBeCloseTo(3.75);
    alwaysOnWithTurns('autonomous');
    expect((await build()).cost.today).toMatchObject({ usd: 2.5, counts: 'autonomous' });
    const team = h.team();
    team.alwaysOn!.since = new Date(clock).toISOString();
    h.store.save(team);
    expect((await build()).cost.today).toMatchObject({ usd: 0 });
    expect((await build()).cost.today).not.toHaveProperty('lowerBound');
  });

  test('a cap recorded in a goal\'s spec is the budget', async () => {
    const team = h.team();
    team.project!.goals[0].text = 'Ship it';
    team.project!.goalFiles!.G1.spec!.text = 'Outcome: x\nSpend cap $1,250.50 for the run';
    h.store.save(team);
    expect((await build()).cost.budget).toEqual({ usd: 1250.5, goal: 'G1' });
  });
});

describe('snapshot.json: trackedPRs come only from the team\'s own records (C3)', () => {
  test('a PR in a task artifact, a PR the orchestrator recorded, and a PR a task names are listed once each, under the member that holds it', async () => {
    const [{ taskId: codeTask }] = (await h.call('orchestrator', 'task_send', { to: 'coder', message: 'Build it' })).json;
    await h.call('coder', 'task_update', { taskId: codeTask, state: 'working', message: 'on it', artifacts: [{ name: 'pr', url: PR }] });
    await h.call('orchestrator', 'task_send', { to: 'reviewer', message: `Review ${PR} and then ${OTHER}` });
    const { trackedPRs } = await build();
    expect(trackedPRs).toEqual([
      { url: PR, repo: 'o/r', number: 28, member: 'coder', source: 'artifact', taskId: codeTask },
      { url: OTHER, repo: 'o/r', number: 29, member: 'reviewer', source: 'message', taskId: expect.any(String) },
    ]);
    notes.apply('guess', { member: { label: 'reviewer', pr: PR } });
    expect((await build()).trackedPRs[0]).toEqual({ url: PR, repo: 'o/r', number: 28, member: 'reviewer', source: 'recorded' });
  });

  test('a PR that is only in the project text, a decision, a follow-up or a notice, and one nobody records, is not listed', async () => {
    const team = h.team();
    team.project!.goals[0].text = `Merge ${STRAY}`;
    team.project!.context = `see ${STRAY}`;
    h.store.save(team);
    notes.apply('guess', { decisions: { add: [`merge ${STRAY}?`] }, followUps: { add: [{ text: `rebase ${STRAY}` }] } });
    waiting = [`[team coder] ${STRAY}`];
    expect((await build()).trackedPRs).toEqual([]);
  });

  test('a team with no PR in its records has none, whatever else is in the repository', async () => {
    expect((await build()).trackedPRs).toEqual([]);
  });
});

describe('snapshot.json: the file', () => {
  test('writeNow writes it beside STATE.md, atomically and valid, and only again when what it says changed', async () => {
    state.touch(h.paseo.api, 'guess');
    await state.writeNow('guess');
    expect(existsSync(join(h.store.folder('guess'), 'STATE.md'))).toBe(true);
    const first = JSON.parse(readFileSync(file(), 'utf8'));
    expect(snapshotSchema.safeParse(first).error?.issues).toBeUndefined();
    expect(readFileSync(file(), 'utf8').endsWith('\n')).toBe(true);
    expect(readdirSync(h.store.folder('guess')).filter(f => f.endsWith('.tmp'))).toEqual([]);

    const past = new Date('2020-01-01T00:00:00Z');
    utimesSync(file(), past, past);
    clock += 60_000;
    await state.writeNow('guess');
    expect(statSync(file()).mtime.getTime()).toBe(past.getTime());
    expect(JSON.parse(readFileSync(file(), 'utf8')).generatedAt).toBe(first.generatedAt);

    usage.coder = { ...usage.coder, turns: 13 };
    await state.writeNow('guess');
    expect(statSync(file()).mtime.getTime()).toBeGreaterThan(past.getTime());
    const next = JSON.parse(readFileSync(file(), 'utf8'));
    expect(next.generatedAt).toBe(new Date(clock).toISOString());
    expect(next.cost.members[0].turns).toBe(13);
  });

  test('a snapshot that cannot be made is logged and STATE.md is still written', async () => {
    const logged: string[] = [];
    const broken = new TeamState({ store: h.store, tasks: h.service, notes, notices: { pending: () => { throw new Error('boom'); } }, now: () => clock, log: m => logged.push(m) });
    broken.touch(h.paseo.api, 'guess');
    await broken.writeNow('guess');
    expect(existsSync(join(h.store.folder('guess'), 'STATE.md'))).toBe(true);
    expect(logged.join()).toMatch(/could not write snapshot.json.*boom/);
  });
});
