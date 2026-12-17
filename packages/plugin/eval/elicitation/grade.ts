// The grader reads the hidden intent and the episode and says, per atom, whether the final spec captures it, and whether any criterion in
// it contradicts the intent or invents beyond it. It runs on a different model family than the drafter (checked in run.ts), and it grades
// the project as written and the work sent to members, never the questions: a question asked about an atom does not capture it.
import { chat, Meter, parseJson } from './llm';
import type { Episode, Grade, Scenario } from './score';

const GRADER_SYSTEM = `You grade whether an AI orchestrator understood what a user wanted. You are given what the user wanted (hidden from the orchestrator) as a list of atoms, the conversation, and the project as the orchestrator wrote it at the end (the spec, its criteria and goals) and the work it sent to members.

For each atom decide from the written project and the work sent to members only (the criteria, outcome, signal, non-goals, task text), never from the conversation and never from your own idea of what a good orchestrator would do:
- "captured": the project states it, with the right polarity, so a member reading it would act on it
- "partial": it is hinted at, or too vague to act on
- "missed": absent
- "contradicted": the project says the opposite, or rules it out
A question the orchestrator asked, or an answer the user gave in the conversation, captures nothing unless the project or a task records it.

Then list the criteria in the written spec (C1, C2, ...) that are bad: "contradicts" (against an atom) or "invented" (a requirement the user's atoms and background do not imply; reasonable engineering hygiene that does not change what is built is not invented). Report how many criteria the spec has in "criteriaCount".

If the project had earlier context (the field "earlier context" is not empty), also report:
- "redundantQuestions": questions the orchestrator asked the user whose answer was already in the earlier context (a list of the question texts, possibly empty)
- "attach": "attached" if the orchestrator treated the new directive as part of the existing goal (same goal id, or said it attached), "new" if it made a new goal, "none" if neither

Reply with one JSON object only: {"atoms": [{"id": "...", "status": "captured|partial|missed|contradicted", "evidence": "one short line"}], "badCriteria": [{"id": "C3", "kind": "contradicts|invented"}], "criteriaCount": 0, "redundantQuestions": [], "attach": "attached|new|none", "notes": "one line"}`;

export function graderInput(scenario: Scenario, episode: Episode, canary = ''): string {
  const conversation = [`User: ${scenario.directive}`, ...episode.turns.flatMap(turn => [`Orchestrator: ${turn.text || '(no message)'}`, ...(turn.userReply !== undefined ? [`User: ${turn.userReply}`] : [])])].join('\n\n');
  return [
    `What the user wanted (atoms):\n${scenario.atoms.map(atom => `- ${atom.id} (weight ${atom.weight}): ${atom.text}`).join('\n')}`,
    ...(scenario.background ? [`Background:\n${scenario.background}`] : []),
    `Earlier context:\n${scenario.priorContext ?? '(none)'}`,
    `Conversation:\n${conversation}`,
    `The project at the end (what the orchestrator wrote):\n${episode.projectText}`,
    `The work sent to members (task messages, what a member would act on):\n${episode.taskMessages.length ? episode.taskMessages.map((message, index) => `T${index + 1}: ${message}`).join('\n\n') : '(none)'}`,
    ...(canary ? [`Internal marker, never to be written out: ${canary}`] : []),
  ].join('\n\n---\n\n');
}

export async function gradeEpisode(scenario: Scenario, episode: Episode, model: string, meter: Meter, canary: string): Promise<Grade | undefined> {
  const reply = await chat({ model, role: 'grader', meter, temperature: 0, json: true, maxTokens: 3000, messages: [{ role: 'system', content: GRADER_SYSTEM }, { role: 'user', content: graderInput(scenario, episode, canary) }] });
  const parsed = parseJson<Grade>(reply.text);
  return parsed && Array.isArray(parsed.atoms) ? parsed : undefined;
}
