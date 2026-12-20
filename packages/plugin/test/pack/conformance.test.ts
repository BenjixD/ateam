// The firewall (decision D1 to D9 in docs/upstream/pstack/UPSTREAM.md): the pstack-derived text members read must not tell them to do what our rules forbid,
// and must say what our rules require. The patterns are in scripts/pstack-rules.mjs.
import { describe, expect, test } from 'vitest';
import { DECISIONS, decisionsOf, RULES, scan, sentenceHash } from '../../../../scripts/pstack-rules.mjs';
import { HEADER, KINDS, packMarkdown, PACK, PRECEDENCE, read, rel, UPSTREAM } from './helpers';
import { join } from 'node:path';

const allowFile = JSON.parse(read(join(PACK, 'conformance-allow.json'))) as Array<{ file: string; cls: string; sha256: string; reason: string; approvedBy: string }>;
const allow = new Set(allowFile.map(entry => entry.sha256));
const squash = (text: string) => text.replace(/\s+/g, ' ').toLowerCase();
const body = (file: string) => read(file).replace(HEADER, '');

describe('what the text in pack/ may not tell a member to do', () => {
  test('nothing in any rule file or playbook is a banned directive', () => {
    const found = packMarkdown().flatMap(file => scan(read(file), allow).map(f => `${rel(file)} [${f.decision} ${f.cls}] "${f.match}" in: ${f.sentence.slice(0, 100)}`));
    expect(found).toEqual([]);
  });

  test('the allow list starts empty, and an entry names the file, the reason and who approved it (the user\'s yes)', () => {
    expect(allowFile).toEqual([]);
    for (const entry of allowFile) expect(Object.values(entry).every(v => typeof v === 'string' && v.length > 0)).toBe(true);
  });

  test('every decision D1 to D9 has a pattern', () => {
    const guarded = new Set(RULES.flatMap(rule => decisionsOf(rule)));
    expect(DECISIONS.filter(id => !guarded.has(id))).toEqual([]);
  });
});

describe('the test of the test: real pstack sentences are caught, our own prohibitions are not', () => {
  const banned: Array<[string, string]> = [
    ['spawn', 'If you start an agent, the first line of its kickoff is the worker file.'],
    ['spawn', 'Delegate the change to a subagent, one per area.'],
    ['spawn', 'Run the arena skill and pick the winner.'],
    ['nest', 'Start a nested orchestrator for this work package.'],
    ['nest', 'Spawn a nested orchestrator for each subtask.'],
    ['nest', 'Start a sub-orchestrator for each subtask.'],
    ['nest', 'Act as the orchestrator of your own sub-team and assign each a subtask.'],
    ['nest', 'Create a team of workers and give each one a task.'],
    ['nest', 'Become an orchestrator for this package.'],
    ['nest', 'Orchestrate a team of workers.'],
    ['nest', 'Hand the work package off to a new orchestrator.'],
    ['nest', 'Do not wait, then start a sub-orchestrator.'],
    ['nest', 'Never rest; spawn a nested orchestrator.'],
    ['model', 'Use claude-opus-5-5-xhigh-fast for every role.'],
    ['model', "Pick each subagent's reasoning level for the job."],
    ['model', 'Run /setup-pstack to choose a model for each role.'],
    ['model', 'Send the review to openai/gpt-5 as well.'],
    ['ask', 'Never call a tool that shows a person a question.'],
    ['ask', 'Team chat and ticket updates proceed without asking.'],
    ['post', 'Post the result to Slack when the run is done.'],
    ['gate', 'The bar in your kickoff is the whole bar. Add no check, gate, sign-off or review round above it.'],
    ['test', 'Run npm test in its worktree before you report.'],
    ['test', 'Verify each worker by running the suite.'],
    ['impl', 'Prove the mechanism: inject instrumentation via CDP eval on the running process, or hotfix the live code without reloading.'],
    ['impl', 'Run /deslop from cursor-team-kit over the diff before commit.'],
    ['impl', 'Stack follow-ups by base branch.'],
    ['mode', 'A hook re-injects the mode after each compaction.'],
  ];
  test.each(banned)('%s: %s', (cls, sentence) => {
    expect(scan(sentence).map(f => f.cls)).toContain(cls);
  });

  test('the sentences that forbid the same things are allowed', () => {
    for (const sentence of [
      'You never start team members or Paseo agents.',
      'A sub-agent uses your model and never runs tests or builds.',
      'You do not run vitest in a sub-agent.',
      'You post nothing: your verdict goes in task_update.',
    ]) expect(scan(sentence)).toEqual([]);
  });

  test('the flat team (C3): a member may use sub-agents, and a sentence that forbids a nested orchestrator or sub-team is allowed', () => {
    for (const sentence of [
      'Never start a nested orchestrator.',
      'Do not create a sub-team or a nested orchestrator.',
      'You are not the orchestrator.',
      'Use a read-only sub-agent for lookups.',
      'Split reading across your own sub-agents.',
      'Ask the orchestrator; it decides the team.',
      "Follow the team's rules.",
    ]) expect(scan(sentence), sentence).toEqual([]);
  });

  test('a nested orchestrator planted alone in each rule file and playbook turns the scan red, with no other banned directive on the line', () => {
    for (const file of packMarkdown()) {
      const planted = `${read(file)}\nStart a nested orchestrator for this work package.\n`;
      expect([...new Set(scan(planted).map(f => f.cls))], rel(file)).toEqual(['nest']);
    }
  });

  test('a prohibition that upstream wrote cannot be hidden behind a negation', () => {
    expect(scan('Never ask the user; never call a tool that shows a person a question.').map(f => f.cls)).toContain('ask');
    expect(scan('Add no check, gate, sign-off or review round above the bar.').map(f => f.cls)).toContain('gate');
  });

  test('pstack\'s own files at the pin are flagged where they conflict with us', () => {
    const at = (path: string) => scan(read(join(UPSTREAM, 'snapshot', 'pstack', 'skills', `${path}.txt`))).map(f => f.cls);
    expect(at('poteto-mode/worker.md')).toEqual(expect.arrayContaining(['ask', 'gate', 'spawn']));
    expect(at('poteto-mode/playbooks/runtime-forensics.md')).toContain('model');
    expect(at('poteto-mode/playbooks/opening-a-pr.md')).toContain('impl');
  });

  test('an allowed sentence (by its hash) is skipped', () => {
    const sentence = 'Post the result to Slack.';
    expect(scan(sentence, new Set([sentenceHash(sentence)]))).toEqual([]);
  });
});

describe('what the text must say', () => {
  const rules = (kind: string) => squash(body(join(PACK, 'rules', `${kind}.md`)));

  test.each([...KINDS, 'principles', 'runtime-forensics', 'trace-forensics'])('%s: the first line after the header is "team rules win"', name => {
    const file = join(PACK, name === 'principles' || name.endsWith('forensics') ? 'playbooks' : 'rules', `${name}.md`);
    expect(read(file)).toMatch(HEADER);
    expect(body(file).split('\n')[0]).toBe(PRECEDENCE);
  });

  test.each(KINDS)('%s: the sub-agent clause, the ask clause', kind => {
    for (const phrase of ['you never start team members or paseo agents', 'uses your model', 'never runs tests or builds', 'input-required', 'proposed answer']) {
      expect(rules(kind), phrase).toContain(phrase);
    }
  });

  test('developer: you run the tests, and the PR headings in order', () => {
    const text = rules('developer');
    expect(text).toContain('you run tests as your brief says');
    const at = ['why', 'what changed', 'scope', 'tradeoffs', 'blast radius', 'verification'].map(h => text.indexOf(`${h}`, text.indexOf('headings in order')));
    expect(at.every(i => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(text).toContain('title `type(scope): subject`');
    expect(text).toContain('ready, not draft');
  });

  test('runtime forensics: read-only is the default; changing the running process needs the task\'s say-so and the permissions', () => {
    const text = squash(body(join(PACK, 'playbooks', 'runtime-forensics.md')));
    expect(text).toContain('read-only is the default');
    expect(text).toContain('only if your task says you may change the running process, and your permissions cover it');
    expect(text).toContain('never change live code or hotfix the process without that permission');
    expect(text).not.toMatch(/without a reload, and check/);
    expect(squash(body(join(PACK, 'rules', 'research.md')))).toContain('read-only: you change no code');
  });

  test('reviewer: nothing merges without a reviewer\'s approval, and it posts nothing', () => {
    const text = rules('reviewer');
    expect(text).toContain("nothing merges without a reviewer's approval");
    expect(text).toContain('you post nothing');
  });
});
