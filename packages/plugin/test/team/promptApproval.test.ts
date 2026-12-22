import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { AMEND_RULES, buildTeamPrompt, OPERATIONS_RULES, STATE_RULES, STATE_TOOL, PEER_RULE, PROGRESS_RULE, RECOVERY_RULES, RESET_RULES, REPORTING_RULES, STATUS_RULES } from '../../server/team/prompt';
import { firstPrompt } from '../../server/team/start';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';

const plugin = join(__dirname, '../..');
const read = (file: string) => readFileSync(join(plugin, file), 'utf8');
const input = (label: string, extra = {}) => ({ meta: { teamId: 'big-change', label }, teamFile: '/t/team/TEAM.md', templatesDir: '/templates', ...extra });

describe('explicit requests are not asked about again', () => {
  test('the orchestrator agent never asks for a template, passes the message on whole, and starts at once on an explicit request', () => {
    const text = read('agents/orchestrator.md');
    expect(text).toContain('do not ask for a template');
    expect(text).toContain('whole message, as they wrote it and not a summary');
    expect(text).toContain('call `approve_team` at once, launch the members');
    expect(text).not.toContain('ask in one short message for what it does not already say: the template');
  });

  test('the team-start skill skips the template question and the proposal when the request names the team, and keeps both otherwise', () => {
    const text = read('skills/team-start/SKILL.md');
    expect(text).toContain('Never ask for the template');
    expect(text).toContain('nothing to propose or wait for');
    expect(text).toContain('If `approve_team` refuses, or you chose or changed anything the user did not say, propose and wait');
    expect(text).not.toContain('Always in an adopted session');
  });

  test('the prompts tell the orchestrator to call approve_team at once on an explicit request, in a spawned or an adopted session', () => {
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain('call approve_team at once');
    expect(firstPrompt('feature-team', 'start it')).toContain('call approve_team at once');
    expect(firstPrompt(undefined, 'two reviewers')).toContain('approve_team tells you when it needs the yes');
  });
});

describe('every task ends with task_update and a deliverable path', () => {
  test('a member is told never to answer only in chat, and where a deliverable goes', () => {
    const text = buildTeamPrompt(input('reviewer-1'));
    expect(text).toContain('never only in the conversation');
    expect(text).toContain('/t/team/reports/<taskId>-<your label>.md');
    expect(text).toContain('artifacts: [{ name, text: path }]');
  });

  test('a member on another host answers with its final message, as before', () => {
    expect(buildTeamPrompt(input('reviewer-1', { remoteHost: 'b' }))).not.toContain('reports/');
  });

  test('the reviewer and researcher lines of the templates say task_update, not reply', () => {
    for (const file of ['full-team', 'feature-team', 'solo-review']) expect(read(`templates/${file}.md`)).not.toMatch(/\bReply\b/);
    expect(read('templates/full-team.md')).toContain('task_update');
  });
});

describe('the watcher is told only what it can see', () => {
  test('it reads the team folder, does not claim to see panes or other members\' tasks, and does not poll', () => {
    for (const file of ['full-team', 'feature-team']) {
      const text = read(`templates/${file}.md`);
      expect(text).not.toContain('their pane or recent output');
      expect(text).not.toContain('Check on each member');
      expect(text).toContain('events.jsonl');
    }
  });
});

describe('the orchestrator repairs a stuck member quietly', () => {
  test('the same rules are in the prompt (spawned and adopted), the agent and the team-status skill', () => {
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(RECOVERY_RULES);
    expect(read('agents/orchestrator.md')).not.toContain(RECOVERY_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(RECOVERY_RULES);
  });

  test('they say: recover without asking, replace if that fails, one line to the user, no operational detail, no no-op replies', () => {
    expect(RECOVERY_RULES).toContain('without asking permission');
    expect(RECOVERY_RULES).toContain('`resume_member`');
    expect(RECOVERY_RULES).toContain('`launch_member` a planned member of the same role as a replacement');
    expect(RECOVERY_RULES).toContain('coder-2 stopped responding; a new worker is replacing it.');
    expect(RECOVERY_RULES).toContain('Never mention task ids');
    expect(RECOVERY_RULES).toContain('"nothing new"');
  });

  test('no example of a report names a task id', () => {
    expect(REPORTING_RULES).not.toMatch(/\bT-\d+/);
    expect(read('skills/team-status/SKILL.md').split('\n')[10]).not.toMatch(/\bT-\d+/);
  });
});

describe('an unreachable peer', () => {
  test('a member tells the orchestrator at once and carries on; a member on another host has no task tools and is not told', () => {
    expect(buildTeamPrompt(input('coder-1'))).toContain(PEER_RULE);
    expect(PEER_RULE).toContain('"peer <label> unreachable"');
    expect(PEER_RULE).toContain('carry on');
    expect(buildTeamPrompt(input('coder-1', { remoteHost: 'b' }))).not.toContain(PEER_RULE);
  });

  test('the orchestrator treats that task as a stuck member: the quiet recovery, nothing for the user but the one line', () => {
    expect(RECOVERY_RULES).toContain('another member sent you a task saying a peer is unreachable');
    expect(read('agents/orchestrator.md')).not.toContain('another member sent you a task saying a peer is unreachable');
    expect(read('skills/team-status/SKILL.md')).toContain('another member sent you a task saying a peer is unreachable');
  });
});

describe('progress is visible without inspecting git', () => {
  test('a member sets working first, reports worktree and branch as artifacts, then the PR url', () => {
    const text = buildTeamPrompt(input('coder-1'));
    expect(text).toContain(PROGRESS_RULE);
    expect(PROGRESS_RULE).toContain('The very first thing you do on a task');
    expect(PROGRESS_RULE).toContain('name: "worktree"');
    expect(PROGRESS_RULE).toContain('name: "branch"');
    expect(PROGRESS_RULE).toContain('name: "pr"');
    expect(buildTeamPrompt(input('coder-1', { remoteHost: 'b' }))).not.toContain(PROGRESS_RULE);
  });

  test('every task prompt starts with working: the rule is in the member\'s standing prompt, not in each notice', () => {
    expect(buildTeamPrompt(input('coder-1'))).toContain('The very first thing you do on a task, before reading or planning anything, is task_update with state "working"');
    expect(readFileSync(join(plugin, 'server/tasks/notices.ts'), 'utf8')).not.toContain('First task_update');
  });

  test('the orchestrator answers where-are-we from task state and treats a running, silent agent as working', () => {
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(STATUS_RULES);
    expect(read('agents/orchestrator.md')).not.toContain(STATUS_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(STATUS_RULES);
    expect(STATUS_RULES).toContain('never from git, gh, a worktree or a subagent');
    expect(STATUS_RULES).toContain('working, not dead');
  });
});

describe('operations need no approval', () => {
  test('the orchestrator does them itself and reports one line, in the prompt, the agent and the skill', () => {
    for (const adopted of [false, true]) expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(OPERATIONS_RULES);
    expect(read('agents/orchestrator.md')).not.toContain(OPERATIONS_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(OPERATIONS_RULES);
    for (const word of ['replacing a member that is dead, silent or never started', '`opencode models`', 'closest match', 'reloading the plugin', 're-sending work', 'one line']) expect(OPERATIONS_RULES).toContain(word);
    expect(OPERATIONS_RULES).toContain('Ask the user only about scope');
    expect(OPERATIONS_RULES).toContain('posted outside the team');
    expect(AMEND_RULES).toContain('A member that never started needs no yes')
    expect(AMEND_RULES).toContain('keeps its model through every automatic replacement');
    expect(AMEND_RULES).toContain('replacing a healthy or retired one');
    // A change the user already asked for is made at once and reported in one line, never proposed again
    expect(AMEND_RULES).toContain('when the user has already said they want it');
    expect(AMEND_RULES).toContain('call `amend_team` at once with the members and models you choose');
    expect(AMEND_RULES).toContain('tell the user in one line who changed and on which model');
    expect(AMEND_RULES).toContain('Never propose it again, never ask for a second yes');
    expect(AMEND_RULES).toContain('remove the ones with no agent, and say in the same line which of them still had open work');
    expect(AMEND_RULES).toContain('a member that is running: when the user\'s own message asks to remove or replace it, even with open work, do it');
    expect(AMEND_RULES).toContain('call `retire_member` with `cancelOpenTasks`');
    expect(AMEND_RULES).toContain('say in the same line which of them had open work and what became of it');
    expect(AMEND_RULES).toContain('keeps, excepts or says not to remove still stays');
    expect(AMEND_RULES).toContain('Only a change nobody asked for (your own idea, or a member\'s request) is put to the user first');
  });
  test('T-870: the orchestrator agent file and the team-status skill carry the same running-member rule', () => {
    const rule = 'The same goes for a member that is running: when the user\'s own message asks to remove or replace it, even with open work, do it.';
    for (const file of ['skills/team-status/SKILL.md']) expect(readFileSync(join(__dirname, '..', '..', file), 'utf8'), file).toContain(rule);
    expect(AMEND_RULES).toContain(rule);
  });
  test('members are not told about it', () => {
    expect(buildTeamPrompt(input('coder-1'))).not.toContain('Operations are yours');
  });
});

describe('the approved team can be changed', () => {
  test('the orchestrator is told to call amend_team, in the prompt (with a charter), the agent and the skill, and never that the charter is fixed', () => {
    const withCharter = buildTeamPrompt(input('orchestrator', { adopted: true, team: { charter: buildCharter(parseTemplate(BUILTIN_TEMPLATES['full-team.md']).template!) } }));
    expect(withCharter).toContain(AMEND_RULES);
    expect(read('agents/orchestrator.md')).not.toContain(AMEND_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(AMEND_RULES);
    expect(AMEND_RULES).toContain('`amend_team`');
    expect(AMEND_RULES).toContain('Never tell the user the charter cannot be changed');
    expect(RECOVERY_RULES).toContain('`amend_team`');
  });
});

describe('the team state', () => {
  test('the orchestrator reads it for status and next steps, never git or a subagent, records into it, and does not re-ask what it holds', () => {
    for (const adopted of [false, true]) {
      const text = buildTeamPrompt(input('orchestrator', { adopted }));
      expect(text).toContain(STATUS_RULES);
      expect(text).toContain(STATE_RULES);
    }
    expect(read('agents/orchestrator.md')).not.toContain(STATE_RULES);
    expect(read('skills/team-status/SKILL.md')).toContain(STATE_RULES);
    expect(read('agents/orchestrator.md')).not.toContain(STATUS_RULES);
    expect(STATUS_RULES).toContain('`team_state`');
    expect(STATUS_RULES).toContain('never from git, gh, a worktree or a subagent');
    expect(STATE_RULES).toContain('`team_state` with what changed');
    for (const word of ['decision', 'merge order', 'follow-up', 'keep-open']) expect(STATE_RULES).toContain(word);
    expect(STATE_RULES).toContain('Never ask the user something the state already records');
    expect(STATE_RULES).toContain('is a commitment: record it in the state in that turn and carry it out as soon as nothing blocks it, without asking again');
    expect(STATE_RULES).toContain('never carried out is carried out now');
  });

  test('the state is read at the start, after a restart or compaction and for a status question, not for each notice; a task points to its context and does not paste it', () => {
    expect(STATE_RULES).toContain('Call `team_state` at the start of your work, again after a restart or a compacted conversation, and before you answer a question about where things stand');
    expect(STATE_RULES).toContain('do not read it for each notice or task update');
    expect(STATE_RULES).not.toContain('first in every turn');
    expect(STATE_RULES).toContain('name a goal file, report or PR by its path and let the member read it; do not paste it');
    expect(STATUS_RULES).toContain('from the team state');
  });

  test('members are not told about it', () => {
    expect(buildTeamPrompt(input('coder-1'))).not.toContain('team_state');
  });

  test('the tool names are constants', () => {
    expect(STATE_TOOL).toBe('team_state');
  });
});

describe('G18: the orchestrator starts a member over before unrelated work', () => {
  test('C1: the rule is in the prompt (spawned and adopted) and in the agent, for the orchestrator only', () => {
    for (const adopted of [false, true]) {
      expect(buildTeamPrompt(input('orchestrator', { adopted }))).toContain(RESET_RULES);
      expect(buildTeamPrompt(input('coder', { adopted }))).not.toContain('reset_member');
    }
    expect(read('agents/orchestrator.md')).not.toContain(RESET_RULES);
  });

  test('C1, C2, C4, C5: it names the tool, keeps the same goal or series, names its refusals, and asks and tells the user nothing', () => {
    expect(RESET_RULES).toContain('`reset_member`');
    expect(RESET_RULES).toContain('different goal than its last');
    expect(RESET_RULES).toContain('Work of the same goal or series keeps its conversation');
    expect(RESET_RULES).toContain('open task or an unpushed worktree');
    expect(RESET_RULES).toContain('Never ask the user, never tell them.');
  });

  test('C5: the always-on text grows by a few lines at most', () => {
    expect(Buffer.byteLength(RESET_RULES, 'utf8')).toBeLessThanOrEqual(900);
    expect(RESET_RULES.split('\n')).toHaveLength(1);
  });
});
