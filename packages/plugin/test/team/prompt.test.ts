import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { ADOPTED_RULES, buildTeamPrompt, GOAL_RULES, PROJECT_RULES, projectFileOf, REPORTING_RULES, ROUTING_RULES } from '../../server/team/prompt';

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
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(GOAL_RULES);
    expect(read('agents/orchestrator.md')).toContain(GOAL_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(GOAL_RULES);
    expect(buildTeamPrompt(input('coder-1'))).not.toContain('Spec G<n>');
    expect(PROJECT_RULES('/p')).toContain('follows the goals rules');
  });

  test('when a spec is written, and when not', () => {
    expect(GOAL_RULES).toContain('two or more members');
    expect(GOAL_RULES).toContain('non-functional side');
    expect(GOAL_RULES).toContain('A small single-member ask (a typo, a one-file fix with a failing test, a lookup) gets no spec');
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

  test('the spec lives in the project context as Spec G<n> vN, work starts on the draft, only a reply approves', () => {
    expect(GOAL_RULES).toContain('`project_update`');
    expect(GOAL_RULES).toContain('Spec G<n> v1 (proposed)');
    expect(GOAL_RULES).toContain("Do not wait for the user's yes");
    expect(GOAL_RULES).toContain('their reply is approval, silence never is');
    expect(GOAL_RULES).toContain('A criterion is "user" only when it carries a verbatim quote');
    expect(GOAL_RULES).toContain('notes that never block');
  });

  test('at most 2 questions per message (3 for a costly fork), each with a proposed answer, queued rather than piled up; an unanswered one is an assumption', () => {
    expect(GOAL_RULES).toContain('at most 2 questions in one message (3 only when a costly irreversible fork needs one of them)');
    expect(GOAL_RULES).toContain('Q<n> <question> (proposed: <answer>)');
    expect(GOAL_RULES).toContain('Questions ride on a message the user is reading anyway');
    expect(GOAL_RULES).toContain('"Next: Q4');
    expect(GOAL_RULES).toContain('a question is asked once');
    expect(GOAL_RULES).toContain('becomes a line "Assumed: <it> (not answered)"');
    expect(GOAL_RULES).toContain('At most 4 questions over the life of a goal');
    expect(GOAL_RULES).toContain('An unanswered question is an assumption');
    expect(GOAL_RULES).toContain('never how to implement it');
    expect(GOAL_RULES).toContain('Only a costly irreversible fork');
    expect(GOAL_RULES).toContain('Every question you put to the user carries its "(proposed: <answer>)" in exactly that form (not "I\'m assuming..."), with no exception');
    expect(GOAL_RULES).toContain('never by its number');
  });

  test('a directive that adds a case, channel or part to an existing goal for the same users attaches to it', () => {
    expect(GOAL_RULES).toContain('adds a case, a channel or a part to what an existing goal already builds, for the same users');
  });

  test('work starts in the first turn: a missing target is assumed or found, never a reason to hold all work back', () => {
    expect(GOAL_RULES).toContain('Nothing else holds work back, and work starts in your first turn');
    expect(GOAL_RULES).toContain('send the task on the target you assume (say so) or tell the member to find it read-only, and ask in the same message');
    expect(GOAL_RULES).toContain('never ask whether to do what they asked: send it');
    expect(GOAL_RULES).toContain('The first turn always starts work: the directive itself is the task');
    expect(GOAL_RULES).toContain('questions, which ride along and never hold work back');
  });

  test('the team-start skill states the same question cap and the same directive rule as the goal rules', () => {
    const start = read('skills/team-start/SKILL.md');
    expect(GOAL_RULES).toContain('at most 2 questions in one message (3 only when a costly irreversible fork needs one of them)');
    expect(start).toContain('at most 2 questions at a time, 3 only when a costly irreversible fork needs one');
    expect(start).not.toMatch(/at most 3 questions/);
    expect(start).toContain('(proposed: <answer>)');
    expect(start).toContain('every task of the goal (coder\'s and reviewer\'s alike) opens with `Directive (verbatim): "');
    expect(GOAL_RULES).toContain('Directive (verbatim)');
  });

  test('read the project before asking: Known lines carry answers and preferences, and a directive phrased as a wish is still work', () => {
    expect(GOAL_RULES).toContain('Read before you ask.');
    expect(GOAL_RULES).toContain('read the project (`project_update` with no input)');
    expect(GOAL_RULES).toContain('Known: answer|preference|term');
    expect(GOAL_RULES).toContain('A fact is only what they said, never your assumption');
    expect(GOAL_RULES).toContain('is not asked again');
    expect(GOAL_RULES).toContain('Carry a fact only where the situation matches');
    expect(GOAL_RULES).toContain('A standing preference');
    expect(GOAL_RULES).toContain('even when phrased as a wish');
    expect(GOAL_RULES).toContain('Directive (verbatim)');
  });

  test('the hand-over shows the spec; auto-off after two ignored specs', () => {
    expect(GOAL_RULES).toContain('at most 10 lines');
    expect(GOAL_RULES).toContain("I'm already working on the directive and the proposed answers");
    expect(GOAL_RULES).toContain('a plain yes, and only that first message, sets the section to approved');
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

  test('grading: a Criteria table and coverage line, who may block, the round cap, the unverifiable outcome', () => {
    expect(GOAL_RULES).toContain('Criteria table');
    expect(GOAL_RULES).toContain('coverage line');
    expect(GOAL_RULES).toContain('draft criteria (a draft signal too) and grader judgements are notes, reported but never a reason for a fix round');
    expect(GOAL_RULES).toContain('unverifiable: no executable signal');
    expect(GOAL_RULES).toContain('At 3 unmet in a row on one criterion, or 5 graded rounds on one PR, stop sending fix rounds and ask the user once');
    expect(GOAL_RULES).toContain('graded against my proposed spec; nothing in it blocked a review');
  });

  test('amend updates the spec version; a one-off fix is a task', () => {
    expect(GOAL_RULES).toContain('rewrite the section and increment its version on every amend (vN to vN+1)');
    expect(GOAL_RULES).not.toContain('(v2)');
    expect(GOAL_RULES).toContain('quote their words');
    expect(GOAL_RULES).toContain('make a criterion "user" only if its text is their quote');
    expect(GOAL_RULES).toContain('say yes to make this a project rule');
    expect(GOAL_RULES).toContain('treated as a one-off fix');
    expect(GOAL_RULES).toContain('When unsure, treat it as a task');
  });

  test('what may block: a draft signal never does; only a user criterion, an approved signal that failed when run, or the directive', () => {
    const block = GOAL_RULES.slice(GOAL_RULES.indexOf('Grading.'), GOAL_RULES.indexOf('Amend.'));
    expect(block).toContain("Only the directive's plain meaning, a user criterion with a quote you recognise, or an approved (or user) signal criterion whose check a reviewer ran and saw fail may block");
    expect(block).toContain('draft criteria (a draft signal too)');
    expect(block).not.toMatch(/or a signal check a reviewer ran/);
    expect(block).toContain('count per criterion and per PR or report only unmet verdicts on criteria that can block (user, or approved signal)');
    expect(block).toContain('If the reviewers differ on a criterion that can block, it counts as unmet; on any other it is a one-time note');
    expect(GOAL_RULES).toContain('a yes to the section makes its other criteria "approved"; until then they are drafts, notes that never block, a drafted signal included');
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
    expect(read('agents/orchestrator.md')).toContain(GOAL_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(GOAL_RULES);
  });
});
