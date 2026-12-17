// The grader reads the hidden intent and the whole episode and says, per facet, whether what the orchestrator wrote and sent captures it.
// It runs on a different model family than the drafter (checked in run.ts).
import { chat, Meter, parseJson } from './llm';
import type { Episode, Grade, Scenario } from './score';

const GRADER_SYSTEM = `You grade whether an AI orchestrator understood what a user wanted. You are given the user's hidden intent (which the orchestrator never saw), a list of facets of it, the conversation, the project context the orchestrator wrote, and the tasks it sent to its team.

For each facet decide, from the project context, the tasks and the conversation only (never from your own idea of what a good orchestrator would do):
- "captured": the orchestrator's goal, criteria or tasks state it, or clearly carry it, so a member reading them would act on it
- "partial": it is hinted at, or stated too vaguely for a member to act on
- "missed": absent, or contradicted
Quote or point to the evidence in one short line. A question the orchestrator asked about a facet does not capture it; only the answer does, and only if it reached the context or a task.

For a second directive in a project that already had a goal (the field "earlier context" is not empty) also report:
- "redundantQuestions": questions the orchestrator asked the user whose answer was already in the earlier context or the earlier conversation (a list of the question texts, possibly empty)
- "attach": "attached" if the orchestrator treated the new directive as part of the existing goal (same goal id, or said it attached), "new" if it made a new goal, "none" if it did neither

Reply with one JSON object only: {"facets": [{"id": "...", "status": "captured|partial|missed", "evidence": "..."}], "redundantQuestions": [], "attach": "attached|new|none", "notes": "one line"}`;

export function graderInput(scenario: Scenario, episode: Episode): string {
  const conversation = [
    ...(scenario.history ?? []).map(entry => `${entry.role === 'user' ? 'User' : 'Orchestrator'} (earlier): ${entry.text}`),
    `User: ${scenario.directive}`,
    ...episode.turns.flatMap(turn => [`Orchestrator: ${turn.text || '(no message)'}`, ...(turn.userReply !== undefined ? [`User: ${turn.userReply}`] : [])]),
  ].join('\n\n');
  return [
    `Hidden intent:\n${scenario.hidden.intent}`,
    `Facets:\n${scenario.hidden.facets.map(facet => `- ${facet.id}: ${facet.text}`).join('\n')}`,
    `Earlier context:\n${scenario.projectContext ?? '(none)'}`,
    `Conversation:\n${conversation}`,
    `Project context at the end:\n${episode.context || '(empty)'}`,
    `Tasks sent to members:\n${episode.taskMessages.length ? episode.taskMessages.map((message, index) => `T-${index + 1}: ${message}`).join('\n\n') : '(none)'}`,
  ].join('\n\n---\n\n');
}

export async function gradeEpisode(scenario: Scenario, episode: Episode, model: string, meter: Meter): Promise<Grade | undefined> {
  const reply = await chat({ model, role: 'grader', meter, temperature: 0, json: true, maxTokens: 3000, messages: [{ role: 'system', content: GRADER_SYSTEM }, { role: 'user', content: graderInput(scenario, episode) }] });
  const parsed = parseJson<Grade>(reply.text);
  return parsed && Array.isArray(parsed.facets) ? parsed : undefined;
}
