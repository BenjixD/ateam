import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { ADOPTED_RULES, ALWAYS_ON_RULES, buildTeamPrompt, GOAL_PROMPT_RULES, GOAL_RULES, PROJECT_RULES, projectFileOf, REPORTING_RULES, ROUTING_RULES } from '../../server/team/prompt';

const plugin = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => readFileSync(join(plugin, file), 'utf8');

const input = (label: string, extra = {}) => ({ meta: { teamId: 'big-change', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates', ...extra });

describe('what the prompts say about reporting', () => {
  test('the orchestrator reports outcomes only, in a sentence, and workers give a one-sentence result', () => {
    for (const adopted of [false, true]) {
      const text = buildTeamPrompt(input('orchestrator', { adopted }));
      expect(text).toContain(REPORTING_RULES);
      expect(REPORTING_RULES).toMatch(/only an outcome/);
      expect(REPORTING_RULES).toMatch(/Say nothing when a worker starts, makes progress, finishes or is retired/);
    }
    expect(buildTeamPrompt(input('coder-1'))).toMatch(/one sentence of at most 200 characters/);
    expect(buildTeamPrompt(input('coder-1', { remoteHost: 'b' }))).toMatch(/one sentence of at most 200 characters/);
  });
});

describe('how the orchestrator answers', () => {
  test('it answers directly as fact, with no provenance preface, in the prompt and in the agent, and still delegates reading', () => {
    expect(ROUTING_RULES).toMatch(/State the answer to the user directly, as fact, with no preface about where it came from/);
    expect(ROUTING_RULES).toMatch(/I haven't read the code myself/);
    expect(ROUTING_RULES).toMatch(/keep a hedge only where the report itself was unsure/);
    expect(ROUTING_RULES).toMatch(/Do not read code/);
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(ROUTING_RULES);
  });
});

describe('the orchestrator\'s prompt', () => {
  test('a spawned orchestrator gets the routing rules and no adoption text', () => {
    const text = buildTeamPrompt(input('orchestrator'));
    expect(text).toContain(ROUTING_RULES);
    expect(text).not.toContain('adopted');
  });

  test('an adopted one is told it is the user\'s own session, how notices arrive, and that only a yes after adoption counts', () => {
    const text = buildTeamPrompt(input('orchestrator', { adopted: true }));
    expect(text).toContain(ADOPTED_RULES);
    expect(text).toContain('nothing was handed over');
    expect(text).toContain('never while they are typing');
    expect(text).toContain('task_wait');
    expect(text).toContain('explicit request for the team, or a yes they gave after the adoption');
    expect(text).toContain('do not loop task_wait');
    expect(buildTeamPrompt(input('orchestrator'))).toContain('Their changes arrive as prompts');
    expect(text).toContain('returns this session to a plain one');
    expect(text).toContain(ROUTING_RULES);
  });

  test('the adoption text comes before the charter paragraph', () => {
    const text = buildTeamPrompt(input('orchestrator', { adopted: true }));
    expect(text.indexOf('adopted as this team')).toBeLessThan(text.indexOf('The team has no approved charter yet'));
  });

  test('a member never gets it, adopted or not', () => {
    expect(buildTeamPrompt(input('coder-1', { adopted: true }))).not.toContain('adopted');
  });
});

describe('the project in the prompts', () => {
  test('the orchestrator is told where PROJECT.md is, to record and keep it current, and how an unrelated brief is confirmed', () => {
    for (const adopted of [false, true]) {
      const text = buildTeamPrompt(input('orchestrator', { adopted }));
      expect(text).toContain(PROJECT_RULES(projectFileOf('/t/TEAM.md')));
      expect(text).toContain('/t/PROJECT.md');
    }
    expect(PROJECT_RULES('/p')).toMatch(/`project_update`/);
    expect(PROJECT_RULES('/p')).toMatch(/after their yes call it again with unrelated: true/);
  });

  test('a member reads PROJECT.md; a remote member, which cannot, gets the goals and outcomes inline', () => {
    expect(buildTeamPrompt(input('coder-1'))).toContain('/t/PROJECT.md for the project your work moves forward');
    const team = { id: 'b', name: 'big-change', workspaceId: 'w', directory: '/d', serverId: 's', createdAt: 'now', members: [], project: { goals: [{ id: 'G1', text: 'Ship it' }], outcomes: [] } };
    const remote = buildTeamPrompt(input('coder-1', { remoteHost: 'b', team }));
    expect(remote).toContain('The project your work moves forward:\nGoals:\n- G1 Ship it');
    expect(remote).not.toContain('PROJECT.md');
  });
});

describe('goals engineering (phase 1a, prompt only)', () => {
  test('the orchestrator gets the goal rules in its prompt, the agent definition and the team-status skill, and members do not', () => {
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(GOAL_PROMPT_RULES);
    expect(read('agents/orchestrator.md')).not.toContain(GOAL_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(GOAL_RULES);
    expect(buildTeamPrompt(input('coder-1'))).not.toContain('Spec G<n>');
    expect(buildTeamPrompt(input('orchestrator'))).not.toContain('The climb.');
  });

  test('G19 C3: the prompt carries the goal rules that apply on every turn and points at the skill for the rest, which holds the same text whole', () => {
    for (const start of ['Goals engineering:', 'The directive is binding.', 'Read before you ask.', 'Tasks carry the criteria.']) expect(GOAL_PROMPT_RULES, start).toContain(start);
    for (const start of ['The climb.', 'The ascertained directive.', 'The spec is the goal\'s record', 'Questions are queued', 'Hand-over.', 'Grading.', 'Amend.']) {
      expect(GOAL_PROMPT_RULES, start).not.toContain(start);
      expect(GOAL_RULES, start).toContain(start);
      expect(read('skills/team-status/SKILL.md'), start).toContain(start);
    }
    expect(GOAL_PROMPT_RULES).toContain('load it before you write, answer, grade or amend a goal spec');
    expect(GOAL_PROMPT_RULES).toContain('Name in every task the tests you know already fail on the base');
    expect(GOAL_PROMPT_RULES.length).toBeLessThan(GOAL_RULES.length / 2);
    expect(PROJECT_RULES('/p')).toContain('follows the goals rules');
  });

  test('when a spec is written, and when not', () => {
    expect(GOAL_RULES).toContain('two or more members');
    expect(GOAL_RULES).toContain('non-functional side');
    expect(GOAL_RULES).toContain('A small single-member ask (a one-line fix, a one-file fix with a failing test, a lookup) gets no spec, no goal and no question');
  });

  test('the climb: so that, stop at an observable signal judged at a glance, no invented metric', () => {
    expect(GOAL_RULES).toContain('"so that...?" two or three times');
    expect(GOAL_RULES).toContain('observable signal');
    expect(GOAL_RULES).toContain('at a glance');
    expect(GOAL_RULES).toContain('Too high');
    expect(GOAL_RULES).toContain('Too low');
    expect(GOAL_RULES).toContain('never invent a metric');
  });

  test('the directive is binding, sent verbatim, with at most 2 alternatives beside it; the climb creates no requirement', () => {
    expect(GOAL_RULES).toContain('The directive is binding');
    expect(GOAL_RULES).toContain('whole and verbatim however long, never narrowed, shortened or replaced');
    expect(GOAL_RULES).toContain('At most 2 alternatives');
    expect(GOAL_RULES).toContain('Everything above the directive (why, outcome, signal) is a draft');
    expect(GOAL_RULES).toContain('"(assumed)"');
    expect(GOAL_RULES).toContain('make a musing, not a requirement');
  });

  test('the spec is a goal record written with project_update, work starts on the draft, only a reply approves', () => {
    expect(GOAL_RULES).toContain('`project_update`');
    expect(GOAL_RULES).toContain('`goal` {id: "new" (or G<n> to amend), spec, version, directive}');
    expect(GOAL_RULES).toContain('Spec G<n> v1 (proposed)');
    expect(GOAL_RULES).toContain("Do not wait for the user's yes");
    expect(GOAL_RULES).toContain('their reply is approval, silence never is');
    expect(GOAL_RULES).toContain('A criterion is "user" only when it carries a verbatim quote');
    expect(GOAL_RULES).toContain('notes that never block');
  });

  test('questions are queued with ask, at most 2 per message (3 for a costly fork), marked asked, closed with the user\'s words; an unanswered one is an assumption', () => {
    expect(GOAL_RULES).toContain('Questions are queued in the project, not written in the spec');
    expect(GOAL_RULES).toContain('`ask` {goal, key, text, proposed, cost}');
    expect(GOAL_RULES).toContain('at most 2 questions to the user in one message (3 only when a costly irreversible fork needs one of them)');
    expect(GOAL_RULES).toContain('Q<n> <question> (proposed: <answer>)');
    expect(GOAL_RULES).toContain('on a message the user is reading anyway');
    expect(GOAL_RULES).toContain('mark them `asked` in the same turn');
    expect(GOAL_RULES).toContain('`close` it: status answered, their answer, their own words in `quote`');
    expect(GOAL_RULES).toContain('A question is asked once');
    expect(GOAL_RULES).toContain('becomes assumed on its own and is never asked again');
    expect(GOAL_RULES).toContain('At most 4 questions over the life of a goal');
    expect(GOAL_RULES).toContain('never how to implement it');
    expect(GOAL_RULES).toContain('Only a costly irreversible fork');
    expect(GOAL_RULES).toContain('every question you put to the user carries its "(proposed: <answer>)" in exactly that form (not "I\'m assuming..."), with no exception');
    expect(GOAL_RULES).toContain('never by its number');
  });

  test('a directive that adds a case, channel or part to an existing goal for the same users attaches to it', () => {
    expect(GOAL_RULES).toContain('adds a case, a channel or a part to what an existing goal already builds, for the same users');
  });

  test('an acknowledgement alone is never the answer to a directive; a mixed one is split clause by clause; the first task carries the directive', () => {
    expect(GOAL_RULES).toContain('a reply that only acknowledges ("Noted", "I\'ll do that") with no task sent is never the answer to a directive');
    expect(GOAL_RULES).toContain('Take a mixed directive clause by clause');
    expect(GOAL_RULES).toContain('that change is the task: send it to a member');
    expect(GOAL_RULES).toContain('the first task for a directive carries it');
  });

  test('work starts in the first turn: a missing target is assumed or found, never a reason to hold all work back', () => {
    expect(GOAL_RULES).toContain('Nothing else holds work back, and work starts in your first turn');
    expect(GOAL_RULES).toContain('send the task on the target you assume (say so) or tell the member to find it read-only, and ask in the same message');
    expect(GOAL_RULES).toContain('Never ask whether to do what they asked: send it');
    expect(GOAL_RULES).toContain('The first turn always starts work: the directive itself is the task');
    expect(GOAL_RULES).toContain('questions, which ride along and never hold work back');
  });

  test('the team-start skill states the same question cap and the same directive rule as the goal rules', () => {
    const start = read('skills/team-start/SKILL.md');
    expect(GOAL_RULES).toContain('at most 2 questions to the user in one message (3 only when a costly irreversible fork needs one of them)');
    expect(start).toContain('at most 2 at a time, 3 only when a costly irreversible fork needs one');
    expect(start).not.toMatch(/at most 3 questions/);
    expect(start).toContain('(proposed: <answer>)');
    expect(start).toContain('every task of the goal (coder\'s and reviewer\'s alike) opens with `Directive (verbatim): "');
    expect(GOAL_RULES).toContain('Directive (verbatim)');
  });

  test('read the project before asking: answers and preferences live in the memory with note, a directive phrased as a wish is still work, a product wish too', () => {
    expect(GOAL_RULES).toContain('Read before you ask.');
    expect(GOAL_RULES).toContain('read the project (`project_update` with no input)');
    expect(GOAL_RULES).toContain('`note` {section: answers|preferences|lessons|glossary, text, quote, scope: goal|project}');
    expect(GOAL_RULES).toContain('a fact is only what they said, never your assumption');
    expect(GOAL_RULES).toContain('A question the project already answers is refused with the answer: use it');
    expect(GOAL_RULES).toContain('only where the situation matches');
    expect(GOAL_RULES).toContain('a standing preference');
    expect(GOAL_RULES).toContain('even when phrased as a wish');
    expect(GOAL_RULES).toContain('A wish about what the product does or shows');
    expect(GOAL_RULES).toContain('never promise in chat what only a change to the product can do');
    expect(GOAL_RULES).toContain('Directive (verbatim)');
  });

  test('the hand-over shows the spec; auto-off after two ignored specs', () => {
    expect(GOAL_RULES).toContain('at most 10 lines');
    expect(GOAL_RULES).toContain("I'm already working on the directive and the proposed answers");
    expect(GOAL_RULES).toContain('a plain yes, and only that first message, sets the spec to approved');
    expect(GOAL_RULES).toContain('After two specs in a row get no reaction, stop asking questions and write specs as one line');
    const start = read('skills/team-start/SKILL.md');
    expect(start).toContain('Spec G<n> v1 (proposed)');
    expect(start).toContain('Do not wait for a yes: launch on the draft');
    expect(start).toContain("the user's whole directive, exactly as they worded it");
    expect(start).toContain('never carries the coder\'s own report');
    expect(start).toContain("I'm already working on the directive and the proposed answers");
  });

  test('criteria travel in task text; reviewers get a task built from the spec, never the coder\'s report; both reviewers on spec\'d goals', () => {
    expect(GOAL_RULES).toContain("A coder's task is the directive as worded, then the criteria that apply");
    expect(GOAL_RULES).toContain("never the coder's own report");
    expect(GOAL_RULES).toContain('Both reviewers grade a goal that has a user or approved criterion');
    expect(GOAL_RULES).toContain('no independence');
  });

  test('the ascertained directive: drafted with the spec, implied concepts listed, revised from answers and findings, never in the directive\'s place', () => {
    expect(GOAL_RULES).toContain('The ascertained directive.');
    expect(GOAL_RULES).toContain('which stays whole in the spec and in every task and is never edited, shortened or replaced');
    expect(GOAL_RULES).toContain('Draft it with the spec in the same call, as `ascertain` {goal, text, implied, kind: climb}');
    expect(GOAL_RULES).toContain('list the concepts the words hide');
    expect(GOAL_RULES).toContain('an answer the user gave (kind answer, ref the closed question');
    expect(GOAL_RULES).toContain("a research or a member's finding (kind research or finding");
    expect(GOAL_RULES).toContain('a criterion (kind criterion, ref its id)');
    expect(GOAL_RULES).toContain('their own words (kind user, with their quote; this is also how they undo a revision)');
    expect(GOAL_RULES).toContain('Who answers a revision follows the team\'s approval mode');
    expect(GOAL_RULES).toContain('under supervised (the default) and autopilot the plugin\'s question is yours to answer, not the user\'s: the revision applies at once (the first draft too)');
    expect(GOAL_RULES).toContain('only under manual mode `project_update` keeps it as a proposal that is not in force');
    expect(GOAL_RULES).not.toContain('under any other mode');
    expect(GOAL_RULES).toContain('`ascertainPending` {goal, decision: confirm}');
    expect(GOAL_RULES).toContain('the result gives you its question: put it to the user word for word as a message of its own (one per goal)');
    expect(GOAL_RULES).toContain('never stands in for the directive');
  });

  test('the spec is written with the user\'s whole message as `directive`, the boundary of their words', () => {
    expect(GOAL_RULES).toContain('Give `directive` the user\'s whole message, exactly as the spec\'s `Directive: "..."` holds it');
    expect(GOAL_RULES).toContain('nothing inside it (a quote mark, an inch mark, a `Criteria:` line) is read as the spec\'s');
  });

  test('tasks carry both directives, the verbatim first; the verbatim directive and quoted criteria block always, an ascertained point by the approval mode and only with a source (G12 C6)', () => {
    expect(GOAL_RULES).toContain('every task of the goal (coder\'s and reviewer\'s alike) also carries it after the verbatim one, as "Directive (ascertained v<n>): <its text>"');
    expect(GOAL_RULES).toContain('never in the verbatim directive\'s place');
    expect(GOAL_RULES).toContain('The verbatim directive\'s plain meaning and the user\'s quoted criteria can block always.');
    expect(read('skills/team-start/SKILL.md')).toContain('Directive (ascertained v<n>)');
  });

  test.each([
    ['supervised and autopilot', 'under supervised (the default) and autopilot it blocks once written'],
    ['manual', 'under manual it is a note until the user has confirmed that ascertained version'],
  ])('G12 C6, %s: the rule for an ascertained point that can block is in the goal rules, the orchestrator prompt and the team-status skill', (_mode, sentence) => {
    for (const text of [GOAL_RULES, read('skills/team-status/SKILL.md')]) {
      expect(text).toContain('An ascertained point can block under the same approval mode as a revision of it');
      expect(text).toContain(sentence);
    }
  });

  test('the spec approval is the orchestrator\'s own under supervised and autopilot; only manual waits for the user\'s yes', () => {
    for (const text of [GOAL_RULES, read('skills/team-status/SKILL.md')]) {
      expect(text).toContain('under supervised (the default) and autopilot the approval is yours to give: write the spec as approved');
      expect(text).toContain('Under supervised (the default) and autopilot you give that yes yourself when you write the spec, so its other criteria are approved at once; only under manual do they stay drafts until the user\'s yes.');
      expect(text).toContain('Under manual, on the user\'s next message: a plain yes, and only that first message, sets the spec to approved');
      expect(text).toContain('you have approved the spec yourself and the hand-over says so ("Approved by me")');
    }
    expect(read('skills/team-start/SKILL.md')).toContain('you have approved the spec yourself: say so in that line ("Approved by me")');
  });

  test('G12 C6: in both modes a blocking ascertained point cites its source (the user\'s words, a project rule, an earlier answer, or a failure shown at this head (the coder\'s output or a reviewer\'s probe)); one that cites neither is a note, as is a gap against an item that cannot block', () => {
    const rule = 'In both modes a blocking ascertained point must cite its source, either the user\'s own words (a quote, a project rule or an earlier answer) or a failure shown at this head (the coder\'s output or a reviewer\'s probe); one that cites neither is a note, and a reviewer reports a gap against an ascertained item that cannot block as a note (a Criteria table line, never a separate list).';
    for (const text of [GOAL_RULES, read('skills/team-status/SKILL.md')]) expect(text).toContain(rule);
    expect(GOAL_RULES).toContain('A reviewer\'s task says which mode the team is in and whether the ascertained version is in force.');
    expect(GOAL_RULES).not.toContain('an ascertained item blocks only once the user has approved it');
  });

  test('grading: a Criteria table and coverage line, who may block, the round cap, the unverifiable outcome', () => {
    expect(GOAL_RULES).toContain('Criteria table');
    expect(GOAL_RULES).toContain('coverage line');
    expect(GOAL_RULES).toContain('draft criteria (a draft signal too) and grader judgements are notes, a verdict line in the Criteria table and never a reason for a fix round');
    expect(GOAL_RULES).toContain('unverifiable: no executable signal');
    expect(GOAL_RULES).toContain('At 3 unmet in a row on one criterion, or 5 graded rounds on one PR, stop sending fix rounds and ask the user once');
    expect(GOAL_RULES).toContain('graded against my proposed spec; nothing in it blocked a review');
  });

  test('G20: a finding blocks only with a rerun failure at this head or a user-hit bug; style remarks are a count; notes are not tracked', () => {
    const block = GOAL_RULES.slice(GOAL_RULES.indexOf('Grading.'), GOAL_RULES.indexOf('Amend.'));
    expect(block).toContain('A finding blocks only if a rerun at this head shows the failure');
    expect(block).toContain("the coder's command and output at that head, or a targeted probe of yours that is not a test run; reviewers run no tests, P10");
    expect(block).toContain('a bug a user would hit, including a reachable way past a permission, consent or approval rule');
    expect(block).toContain('shown by file:line and the input that gets through (a run is not needed for that)');
    expect(block).not.toContain('a reviewer ran and saw fail');
    expect(block).toContain('Style, naming and structure remarks are dropped: only their count is reported');
    expect(block).toContain('Notes are counted, never tracked or made into follow-up tasks or lists');
    expect(block).toContain('draft criteria (a draft signal too) and grader judgements are notes');
    expect(read('skills/team-status/SKILL.md')).toContain(block);
  });

  test('amend updates the spec version; a one-off fix is a task', () => {
    expect(GOAL_RULES).toContain('rewrite the spec with \`goal\` at one version more (a rejected call says the current one: read and retry)');
    expect(GOAL_RULES).not.toContain('(v2)');
    expect(GOAL_RULES).toContain('quote their words');
    expect(GOAL_RULES).toContain('make a criterion "user" only if its text is their quote');
    expect(GOAL_RULES).toContain('say yes to make this a project rule');
    expect(GOAL_RULES).toContain('treated as a one-off fix');
    expect(GOAL_RULES).toContain('When unsure, treat it as a task');
  });

  test('what may block: a draft signal never does; only a user criterion, an approved signal that failed when run, or the directive', () => {
    const block = GOAL_RULES.slice(GOAL_RULES.indexOf('Grading.'), GOAL_RULES.indexOf('Amend.'));
    expect(block).toContain("Only the directive's plain meaning, a user criterion with a quote you recognise, or an approved (or user) signal criterion whose check fails at this head (the coder's command and output, or a reviewer's probe) may block");
    expect(block).toContain('draft criteria (a draft signal too)');
    expect(block).not.toMatch(/or a signal check a reviewer ran/);
    expect(block).toContain('count per criterion and per PR or report only unmet verdicts on criteria that can block (user, or approved signal)');
    expect(block).toContain('If the reviewers differ on a criterion that can block, it counts as unmet; on any other it is a one-time note');
    expect(GOAL_RULES).toContain('a yes to the spec makes its other criteria "approved"; until then they are drafts, notes that never block, a drafted signal included');
    expect(GOAL_RULES).toContain('[signal|grader|human; user "<verbatim quote>" | approved | draft]');
    expect(GOAL_RULES).toContain('graded against my proposed spec; nothing in it blocked a review');
  });

  test('the directive reaches the task whole and verbatim, whatever its length; only the hand-over excerpt is cut', () => {
    expect(GOAL_RULES).not.toContain('(at most 300 characters)');
    expect(GOAL_RULES).toContain('send the task for it with exactly those words, whole and verbatim however long');
    expect(GOAL_RULES).toContain('no size cap applies to what a member receives or to the spec section');
    expect(GOAL_RULES).toContain('Only the excerpt shown in the hand-over may be cut (to 300 characters, marked "excerpt"), and the spec section keeps the full text');
    expect(GOAL_RULES).toContain('Directive: "<their words, whole>"');
    expect(read('skills/team-start/SKILL.md')).toContain("the user's whole directive, exactly as they worded it and however long");
  });

  test('the same rules are in every copy', () => {
    const start = read('skills/team-start/SKILL.md');
    expect(start).toContain('| approved | draft]');
    expect(start).toContain('a drafted signal too');
    expect(read('agents/orchestrator.md')).not.toContain(GOAL_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(GOAL_RULES);
  });
});

describe('an always-on orchestrator\'s rules (G7, C3, C6)', () => {
  const team = (alwaysOn?: { dailyBudget: number; since: string; budgetCounts?: 'autonomous' | 'all' }) => ({ id: 'big-change', name: 'big-change', directory: '/d', workspaceId: 'w', serverId: 's', createdAt: 'x', members: [], ...(alwaysOn ? { alwaysOn } : {}) });

  test('are in its prompt only when the team is always-on, with its budget: tell_user for what needs the user, no text at all when nothing is new, nothing posted outside, nothing deleted', () => {
    for (const adopted of [false, true]) {
      const on = buildTeamPrompt(input('orchestrator', { adopted, team: team({ dailyBudget: 3.5, since: 'x' }) }));
      expect(on).toContain('You are an always-on orchestrator');
      expect(on).toContain('call `tell_user`');
      expect(on).toContain('end the turn with no text at all');
      expect(on).not.toMatch(/end the turn with exactly NO_REPLY|end the turn with NO_REPLY/);
      expect(on).toMatch(/Post nothing outside the team .* without the user's yes/);
      expect(on).toContain('Delete nothing');
      expect(on).toContain('daily budget is $3.5');
      expect(on).toContain('it counts every turn, including the ones the user types');
      expect(buildTeamPrompt(input('orchestrator', { adopted, team: team({ dailyBudget: 3.5, since: 'x', budgetCounts: 'autonomous' }) }))).toContain('it counts only the turns nobody asked for');
      expect(on).not.toContain('BUDGET');
      expect(buildTeamPrompt(input('orchestrator', { adopted, team: team() }))).not.toContain('always-on');
    }
    expect(ALWAYS_ON_RULES).toContain('tell_user');
  });

  test('an orchestrator that told the user something ends the turn with a line stating it; one that told nobody anything ends with no text at all, never NO_REPLY (the pilot\'s hourly turns showed "NO_REPLY" in the session)', () => {
    expect(ALWAYS_ON_RULES).toMatch(/end that turn with one line of chat text that states the notice/);
    expect(ALWAYS_ON_RULES).toMatch(/Never end a turn silently after a `tell_user` call that delivered a notice/);
    expect(ALWAYS_ON_RULES).toMatch(/When you find nothing new and no `tell_user` call of this turn delivered a notice/);
    expect(ALWAYS_ON_RULES).toMatch(/end the turn with no text at all: write no final message/);
    expect(ALWAYS_ON_RULES).toMatch(/never "NO_REPLY", "Noted", "all quiet"/);
    expect(ALWAYS_ON_RULES).not.toMatch(/exactly NO_REPLY|with NO_REPLY\./);
  });

  test('an existing team whose approved charter still says to end a quiet turn with NO_REPLY: the rules override it, and they come after the charter sentence (#91 review)', () => {
    const legacy = { ...team({ dailyBudget: 5, since: 'x' }), charter: { template: 'pr-review', members: [], rules: 'A turn with nothing new ends with exactly NO_REPLY.' } } as never;
    const text = buildTeamPrompt(input('orchestrator', { team: legacy }));
    expect(text).toContain('The user approved the charter "pr-review"');
    expect(text.indexOf('Keep the team within it')).toBeLessThan(text.indexOf('These rules replace any older instruction'));
    expect(text).toMatch(/replace any older instruction, in the team file, its charter or a template, to end a quiet turn with NO_REPLY/);
    expect(buildTeamPrompt(input('orchestrator', { team: { ...(legacy as object), alwaysOn: undefined } as never }))).not.toContain('replace any older instruction');
  });

  test('a member\'s prompt does not carry them', () => {
    expect(buildTeamPrompt(input('coder-1', { team: team({ dailyBudget: 5, since: 'x' }) }))).not.toContain('always-on orchestrator');
  });
});
