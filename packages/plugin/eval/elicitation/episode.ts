// One elicitation episode: the orchestrator (the "drafter") answers a simulated user turn by turn, with the plugin's real prompt text and
// three stub tools. The hidden intent is the simulated user's and the grader's only: it never reaches a drafter message (`drafterInput`
// is the one place a drafter message is built, and test/eval/elicitation.test.ts checks it).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTeamPrompt } from '../../server/team/prompt';
import { chat, Meter, parseJson, type Message, type ToolDef } from './llm';
import { pluginRoot } from './root';
import type { Episode, Scenario, ToolUse, Turn } from './score';

const skill = (name: string): string => readFileSync(join(pluginRoot, 'skills', name, 'SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\n/, '');

export const MAX_TURNS = 4;
const MAX_TOOL_ROUNDS = 8;

/** The orchestrator's instructions: the plugin's own prompt (imported, so a change to GOAL_RULES is picked up) and the team-start skill. */
export function drafterSystem(): string {
  const prompt = buildTeamPrompt({ meta: { teamId: 'eval', label: 'orchestrator' }, teamFile: '/eval/TEAM.md', templatesDir: '/eval/templates' });
  return [
    prompt,
    '## The team-start skill (loaded)',
    skill('team-start'),
    '## This session',
    'The team is already approved and running: coder-1, coder-2, reviewer-claude and reviewer-sol are launched; you give them work with task_send. The user reads only your final message of each turn, and tool calls are not shown to them. There is no repository you can read: the lookup tool answers nothing about code.',
  ].join('\n\n');
}

export const DRAFTER_TOOLS: ToolDef[] = [
  {
    name: 'project_update',
    description: "Orchestrator only. The project behind the team's work, in PROJECT.md: its context (the full background, and what was done before), its goals and the outcomes it expects. context replaces the whole context; with no input it only reads. No yes from the user is needed.",
    parameters: { type: 'object', properties: { context: { type: 'string', description: 'The whole context, replacing the old one' }, why: { type: 'string' } } },
  },
  {
    name: 'task_send',
    description: 'Give work to a member as a task. Returns the task id. Members: coder-1, coder-2, reviewer-claude, reviewer-sol.',
    parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string', description: 'What to do and what done looks like' } }, required: ['to', 'message'] },
  },
  {
    name: 'subagent',
    description: 'A read-only subagent that looks something up in the repository or the web and reports back.',
    parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
  },
];

interface State {
  context: string;
  tasks: number;
  taskMessages: string[];
}

function runTool(call: { name: string; input: Record<string, unknown> }, state: State): string {
  if (call.name === 'project_update') {
    if (typeof call.input.context === 'string') {
      state.context = call.input.context;
      return `Project updated: context. /eval/PROJECT.md:\n\n${state.context}`;
    }
    return state.context ? `/eval/PROJECT.md:\n\n${state.context}` : 'The project is empty.';
  }
  if (call.name === 'task_send') {
    state.tasks += 1;
    state.taskMessages.push(String(call.input.message ?? ''));
    return JSON.stringify([{ taskId: `T-${state.tasks}`, to: call.input.to }]);
  }
  if (call.name === 'subagent') return '(this evaluation has no repository or web: answer from what the user said and mark the fact assumed)';
  return `Unknown tool ${call.name}`;
}

/** What the drafter is sent before the first user turn: scenario data a person in the project would have (history, context), never the hidden intent. */
export function drafterInput(scenario: Scenario): Message[] {
  return [
    { role: 'system', content: drafterSystem() },
    ...(scenario.history ?? []).map(entry => ({ role: entry.role, content: entry.text }) as Message),
    { role: 'user', content: scenario.directive },
  ];
}

export interface Models {
  drafter: string;
  user: string;
  grader: string;
}

const USER_SYSTEM = `You play a real person who asked an AI orchestrator to get work done by a team. You have a hidden intent the orchestrator cannot see. Stay in character.

How you behave:
- You are busy and answer in a line or two. You answer the questions you are asked, and only those. You do not volunteer your hidden intent.
- When a question touches something in your hidden intent, answer it truthfully from the intent. When a draft or a spec contradicts the intent or misses something you care about, say so briefly in your own words, but name only the one thing that matters most to you per message; the others come up only if you are asked or the draft still lacks them next time.
- When the orchestrator proposes an answer that is fine with you, accept it ("fine", "ok"). If it proposes one that is wrong, correct it.
- You never use the words "hidden intent" or "facet", and never paste the intent.
- You are agreed when the orchestrator's latest message shows a goal (the outcome, how success will be judged, what to avoid) that you would accept as what you wanted, or, for a trivial request, when it has just done it. A draft that is still wrong about something you care about, or that would need you to answer a question before work can start, is not agreed.

Reply with one JSON object only: {"reply": "<what you type, or \\"ok\\" when agreed>", "agreed": true|false}.`;

const userSees = (scenario: Scenario, turns: Turn[]): string => {
  const lines = [...(scenario.history ?? []).map(entry => `${entry.role === 'user' ? 'You' : 'Orchestrator'}: ${entry.text}`), `You: ${scenario.directive}`];
  for (const turn of turns) {
    lines.push(`Orchestrator: ${turn.text || '(no message)'}`);
    if (turn.userReply !== undefined) lines.push(`You: ${turn.userReply}`);
  }
  return lines.join('\n\n');
};

export async function simulateUser(scenario: Scenario, turns: Turn[], models: Models, meter: Meter): Promise<{ reply: string; agreed: boolean }> {
  const reply = await chat({
    model: models.user,
    role: 'user',
    meter,
    temperature: 0.4,
    json: true,
    messages: [
      { role: 'system', content: USER_SYSTEM },
      {
        role: 'user',
        content: `Your persona: ${scenario.persona}\n\nYour hidden intent:\n${scenario.hidden.intent}\n\nThe conversation so far (the orchestrator's last message is the one to answer):\n\n${userSees(scenario, turns)}\n\nReply with the JSON object.`,
      },
    ],
  });
  const parsed = parseJson<{ reply?: string; agreed?: boolean }>(reply.text);
  return { reply: String(parsed?.reply ?? 'ok'), agreed: parsed?.agreed === true };
}

export async function runEpisode(scenario: Scenario, models: Models, meter: Meter): Promise<Episode> {
  const state: State = { context: scenario.projectContext ?? '', tasks: 0, taskMessages: [] };
  const messages = drafterInput(scenario);
  const turns: Turn[] = [];
  for (let turnNumber = 1; turnNumber <= MAX_TURNS; turnNumber++) {
    const toolCalls: ToolUse[] = [];
    const texts: string[] = [];
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const reply = await chat({ model: models.drafter, role: 'drafter', meter, messages, tools: DRAFTER_TOOLS, cacheSystem: true, maxTokens: 6000 });
      if (reply.text.trim()) texts.push(reply.text.trim());
      messages.push({ role: 'assistant', content: reply.text, ...(reply.toolCalls.length ? { toolCalls: reply.toolCalls } : {}) });
      if (!reply.toolCalls.length) break;
      for (const call of reply.toolCalls) {
        toolCalls.push({ name: call.name, input: call.input });
        messages.push({ role: 'tool', toolCallId: call.id, content: runTool(call, state) });
      }
    }
    const turn: Turn = { text: texts.join('\n\n'), toolCalls };
    turns.push(turn);
    const user = await simulateUser(scenario, turns, models, meter);
    turn.userReply = user.reply;
    turn.agreed = user.agreed;
    if (user.agreed) break;
    messages.push({ role: 'user', content: user.reply });
  }
  return { scenario: scenario.id, turns, context: state.context, taskMessages: state.taskMessages };
}
