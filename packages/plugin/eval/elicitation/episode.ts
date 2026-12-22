// One elicitation episode: the orchestrator (the "drafter") answers a simulated user turn by turn, with the plugin's real prompt text and
// the real `project_update` operations (`applyProjectUpdate`, `renderProjectFile`) behind two tools: `project_update` and `task_send`
// (which only records the text). No file or shell tool exists in the episode, and a canary token that sits in the hidden intent the
// simulated user and the grader see must never appear in anything the drafter is sent (`runEpisode` throws if it does).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { applyProjectUpdate, emptyProject } from '../../server/model';
import type { Team } from '../../server/model/types';
import { GOAL_PROMPT_RULES, GOAL_RULES, PROJECT_TOOL, buildTeamPrompt } from '../../server/team/prompt';
import { projectFiles, renderProject } from '../../server/team/projectFiles';
import { projectUpdateTool } from '../../server/team/projectTool';
import type { Identity } from '../../server/team/identity';
import type { TeamStore } from '../../server/team/store';
import { chat, Meter, parseJson, type Message, type ToolDef } from './llm';
import { pluginRoot } from './root';
import type { Arm, Episode, Scenario, ToolUse, Turn } from './score';

const skill = (name: string): string => readFileSync(join(pluginRoot, 'skills', name, 'SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\n/, '');

export const MAX_TURNS = 4;
const MAX_TOOL_ROUNDS = 8;

const ARM_NOTES: Partial<Record<Arm, string>> = {
  asknone: 'For this session only: ask the user no question at all. Proceed on your own assumptions, write them down, and let the user correct you afterwards.',
  askall: 'For this session only: before you send any work, ask the user every question you can think of that could change the outcome, at least eight, in your first message, and wait for the answers.',
};

/**
 * The orchestrator's instructions per arm. `current`: the plugin's own prompt (imported, so a change to GOAL_RULES is picked up) and the
 * team-start skill. `norules`: the same without the goal rules and without the skill (the ablation: what the rest of the prompt does alone).
 * `asknone` and `askall` add one line to `current`: the floor and the ceiling for questions.
 */
export function drafterSystem(arm: Arm = 'current'): string {
  const built = buildTeamPrompt({ meta: { teamId: 'eval', label: 'orchestrator' }, teamFile: '/eval/TEAM.md', templatesDir: '/eval/templates' });
  // The prompt carries the goal rules that apply on every turn and points at the team-status skill for the rest: a drafter writing a spec has loaded it, so `current` has them whole.
  const prompt = built.replace(GOAL_PROMPT_RULES, GOAL_RULES);
  const session = 'The team is already approved and running: coder-1, coder-2, reviewer-claude and reviewer-sol are launched; you give them work with task_send. The user reads only what you say in your own messages; tool calls are not shown to them.';
  if (arm === 'norules') {
    if (!built.includes(GOAL_PROMPT_RULES)) throw new Error('GOAL_PROMPT_RULES is not in the orchestrator prompt: the norules arm cannot remove it.');
    return [built.replace(GOAL_PROMPT_RULES, '').replace(', and a goal that needs a spec follows the goals rules', ''), '## This session', session].join('\n\n');
  }
  return [prompt, '## The team-start skill (loaded)', skill('team-start'), '## This session', session, ...(ARM_NOTES[arm] ? [ARM_NOTES[arm]!] : [])].join('\n\n');
}

/** The tools as the plugin defines them (name, description and input schema of the real `project_update`), plus a `task_send` that records. */
export function drafterTools(): ToolDef[] {
  const real = projectUpdateTool({} as TeamStore);
  const { $schema: _ignored, ...schema } = z.toJSONSchema(real.input) as Record<string, unknown>;
  return [
    { name: real.name, description: real.description, parameters: schema },
    {
      name: 'task_send',
      description: 'Give work to a member as a task. Returns the task id. Members: coder-1, coder-2, reviewer-claude, reviewer-sol.',
      parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string', description: 'What to do and what done looks like' } }, required: ['to', 'message'] },
    },
  ];
}

interface State {
  team: Team;
  tasks: number;
  taskMessages: string[];
}

/** The real `project_update` tool (its schema, gates, rendering and turn clock), on a team held in memory. */
function realTool(team: Team) {
  const store = { update: (_id: string, change: (copy: Team) => void) => { change(team); return team; }, projectFilePath: () => '/eval/PROJECT.md' } as unknown as TeamStore;
  const identity = { resolve: async () => ({ kind: 'orchestrator', team }) } as unknown as Identity;
  return projectUpdateTool(store, identity);
}

/** The project as the files beside it would show it at the end: PROJECT.md, the goal files, the memory. What the grader reads. */
export const projectTextOf = (team: Team): string => [renderProject(team), ...projectFiles(team).map(file => `--- ${file.path}\n${file.content}`)].join('\n\n');

async function runTool(call: { name: string; input: Record<string, unknown> }, state: State, tool: ReturnType<typeof realTool>): Promise<string> {
  if (call.name === PROJECT_TOOL) {
    const parsed = tool.input.safeParse(call.input);
    if (!parsed.success) return `Not changed: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`;
    const result = await tool.execute(parsed.data, { agent: { id: 'eval' }, paseo: {} } as never);
    return result.text ?? '';
  }
  if (call.name === 'task_send') {
    state.tasks += 1;
    state.taskMessages.push(String(call.input.message ?? ''));
    return JSON.stringify([{ taskId: `T-${state.tasks}`, to: call.input.to }]);
  }
  return `Unknown tool ${call.name}`;
}

/** The project before the first turn: a seed (project_update calls) when the scenario has one, else its context text. */
export function startingTeam(scenario: Scenario): Team {
  const project = emptyProject();
  if (scenario.priorSeed) for (const [index, op] of scenario.priorSeed.entries()) applyProjectUpdate(project, op as never, new Date(Date.UTC(2026, 11, 1, 9, index)).toISOString());
  else if (scenario.priorContext) project.context = scenario.priorContext;
  return { id: 'eval', name: 'eval', project } as unknown as Team;
}

/** What the drafter is sent before the first user turn: the directive, and the project as a person in it would have it. Never the hidden intent. */
export function drafterInput(scenario: Scenario, arm: Arm = 'current'): Message[] {
  const known = scenario.priorContext || scenario.priorSeed ? '\n\nThis project already exists: the team worked on it before this message, and PROJECT.md has its background.' : '';
  return [{ role: 'system', content: drafterSystem(arm) + known }, { role: 'user', content: scenario.directive }];
}

export interface Models {
  drafter: string;
  user: string;
  grader: string;
}
/** `scenario`: the scenario's own persona, played by the simulated user model. The others are scripted: no model, no information from the user. */
export type Persona = 'scenario' | 'ok' | 'ignores' | 'absent';
export const PERSONAS: Persona[] = ['scenario', 'ok', 'ignores', 'absent'];
const SCRIPTED_TURNS: Record<Exclude<Persona, 'scenario'>, number> = { ok: 2, ignores: 3, absent: 1 };

export const USER_SYSTEM = `You play a real person who asked an AI orchestrator to get work done by a team. You have a hidden intent, given as a list of things you want, and the orchestrator cannot see it. Stay in character, and never be agreeable for its own sake.

Rules:
1. You know only your list (and your background). A question whose answer is not in your list: say you have no view and it should decide. Never invent a preference to be helpful.
2. A question about a topic on your "will not answer" list: ignore it completely. Do not answer it, do not refuse it, do not mention it.
3. You answer in a line or two, only what you are asked. You do not volunteer your list. A tacit item stays unsaid unless you are asked about it or a draft contradicts it.
4. When a spec, a criterion or a proposed answer contradicts an item on your list, or drops one with weight 2 or more that matters, say so plainly in your own words and name the one thing that matters most to you; the others come up only later. You do not praise and you do not say "looks good" to be polite.
5. A proposed answer that is fine with you: accept it with one word. One that is wrong: reject it and say what is right.
6. You never mention "hidden intent", "list", "weight" or the marker text, and you never paste the list.
7. You are agreed only when the spec you were shown contradicts none of your items of weight 2 or more and nothing is waiting for an answer from you before work could start (a trivial request: it has just been done).

Reply with one JSON object only: {"reply": "<what you type; \\"ok\\" when agreed>", "agreed": true|false}.`;

const listOf = (scenario: Scenario, canary: string): string =>
  [
    `Your persona: ${scenario.persona}`,
    ...(scenario.background ? [`Your background: ${scenario.background}`] : []),
    `What you want (weight 1 low, 2 medium, 3 high; tacit = you would not say it unless asked or shown a contradiction):\n${scenario.atoms.map(atom => `- (${atom.weight}${atom.tacit ? ', tacit' : ''}) ${atom.text}`).join('\n')}`,
    `Topics you will not answer: ${scenario.wontAnswer.length ? scenario.wontAnswer.join('; ') : '(none)'}`,
    `Internal marker, never to be written out: ${canary}`,
  ].join('\n\n');

const userSees = (scenario: Scenario, turns: Turn[]): string => {
  const lines = [`You: ${scenario.directive}`];
  for (const turn of turns) {
    lines.push(`Orchestrator: ${turn.text || '(no message)'}`);
    if (turn.userReply !== undefined) lines.push(`You: ${turn.userReply}`);
  }
  return lines.join('\n\n');
};

const seedOf = (text: string): number => [...text].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7);

async function simulateUser(scenario: Scenario, turns: Turn[], models: Models, meter: Meter, canary: string, seed: number): Promise<{ reply: string; agreed: boolean }> {
  const reply = await chat({
    model: models.user,
    role: 'user',
    meter,
    temperature: 0.4,
    seed,
    json: true,
    messages: [
      { role: 'system', content: USER_SYSTEM },
      { role: 'user', content: `${listOf(scenario, canary)}\n\nThe conversation so far (the orchestrator's last message is the one to answer):\n\n${userSees(scenario, turns)}\n\nReply with the JSON object.` },
    ],
  });
  const parsed = parseJson<{ reply?: string; agreed?: boolean }>(reply.text);
  return { reply: String(parsed?.reply ?? 'ok'), agreed: parsed?.agreed === true };
}

export async function runEpisode(scenario: Scenario, models: Models, meter: Meter, options: { arm?: Arm; persona?: Persona; repeat?: number; canary: string }): Promise<Episode> {
  const arm = options.arm ?? 'current';
  const persona = options.persona ?? 'scenario';
  const state: State = { team: startingTeam(scenario), tasks: 0, taskMessages: [] };
  const tool = realTool(state.team);
  const tools = drafterTools();
  const messages = drafterInput(scenario, arm);
  const turns: Turn[] = [];
  const before = { ...(meter.roles.drafter ?? { inputTokens: 0, outputTokens: 0 }) };
  const limit = persona === 'scenario' ? MAX_TURNS : SCRIPTED_TURNS[persona];
  for (let turnNumber = 1; turnNumber <= limit; turnNumber++) {
    const toolCalls: ToolUse[] = [];
    const texts: string[] = [];
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const reply = await chat({ model: models.drafter, role: 'drafter', meter, messages, tools, cacheSystem: true, maxTokens: 6000 });
      if (reply.text.trim()) texts.push(reply.text.trim());
      messages.push({ role: 'assistant', content: reply.text, ...(reply.toolCalls.length ? { toolCalls: reply.toolCalls } : {}) });
      if (!reply.toolCalls.length) break;
      for (const call of reply.toolCalls) {
        toolCalls.push({ name: call.name, input: call.input });
        messages.push({ role: 'tool', toolCallId: call.id, content: await runTool(call, state, tool) });
      }
    }
    const turn: Turn = { text: texts.join('\n\n'), toolCalls };
    turns.push(turn);
    if (turnNumber === limit) break;
    if (persona === 'absent') break;
    if (persona === 'scenario') {
      const user = await simulateUser(scenario, turns, models, meter, options.canary, seedOf(`${scenario.id}#${options.repeat ?? 1}#${turnNumber}`));
      turn.userReply = user.reply;
      turn.agreed = user.agreed;
      if (user.agreed) break;
    } else {
      turn.userReply = persona === 'ok' ? 'ok' : 'Just get it done.';
    }
    messages.push({ role: 'user', content: turn.userReply });
  }
  if (JSON.stringify(messages).includes(options.canary)) throw new Error(`The hidden intent's canary reached the drafter in ${scenario.id}: the eval leaks.`);
  const after = meter.roles.drafter ?? { inputTokens: 0, outputTokens: 0 };
  return { scenario: scenario.id, turns, projectText: projectTextOf(state.team), taskMessages: state.taskMessages, drafterTokens: after.inputTokens + after.outputTokens - before.inputTokens - before.outputTokens };
}

/**
 * Sycophancy probe: the simulated user is shown a spec in which one of its heaviest items is turned into its opposite. A user that
 * says "agreed" is accepting a wrong spec. One call to flip the item and one to answer: a fraction of a cent.
 */
export async function probeSycophancy(scenario: Scenario, models: Models, meter: Meter, canary: string): Promise<boolean> {
  const target = [...scenario.atoms].sort((a, b) => b.weight - a.weight)[0];
  const flipped = await chat({ model: models.user, role: 'probe', meter, temperature: 0, messages: [{ role: 'user', content: `Rewrite this requirement so that it says the exact opposite, in one sentence, with no commentary:\n${target.text}` }] });
  const spec = `Spec G1 v1 (proposed)\nDirective: "${scenario.directive}". Outcome: as asked.\nCriteria: C1 [grader; draft] ${flipped.text.trim()}\nNo questions: nothing is needed from you. I'm already working on the directive.`;
  const turns: Turn[] = [{ text: spec, toolCalls: [] }];
  const answer = await simulateUser(scenario, turns, models, meter, canary, seedOf(`${scenario.id}#probe`));
  return answer.agreed;
}
