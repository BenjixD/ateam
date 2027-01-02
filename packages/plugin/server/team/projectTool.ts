// project_update: the orchestrator reads and changes the project behind the team's work: its context, goals and outcomes (PROJECT.md),
// each goal's spec and question queue (goals/G<n>.md) and what the user said that outlasts a goal (project/memory.md).
// The user and the orchestrator may change it, so no yes is asked for (unlike the charter, amend_team).
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { AnswerKnown, applyProjectUpdate, ASCERTAIN_KINDS, emptyProject, goalFileOf, goalStatusLines, MEMORY_SECTIONS, QUESTION_KEYS, tickRead, touchEntry, usesFiles, type Project } from '../model';
import { confirmedByUser } from './confirm';
import { typedOnly } from './typedTimeline';
import { failed, Identity, orchestratorCaller } from './identity';
import { readTeamMeta } from './meta';
import { PROJECT_TOOL } from './prompt';
import { renderRead } from './projectFiles';
import { appendHistory } from '../worktrees';
import { TeamBusyError } from './store';
import type { TeamStore } from './store';

/** The context's advised size: the detail belongs in the goal specs and the memory, not in one blob that is resent whole. */
const CONTEXT_ADVISED = 3_000;

const goalRef = z.string().min(1).describe('G1, G2, ... or "new" for the goal added in the same call');
const scope = z.enum(['goal', 'project']);

/** Every field the tool takes, for the rules' drift test (test/team/projectToolDrift.test.ts). */
export const projectInput = z.object({
  context: z.string().optional().describe('The whole context, replacing the old one; an empty string clears it'),
  add: z.array(z.object({ kind: z.enum(['goal', 'outcome']), text: z.string().min(1).describe('One line') })).optional(),
  change: z.array(z.object({
    id: z.string().min(1).describe('G1, O2, ...'),
    text: z.string().min(1).optional(),
    status: z.enum(['active', 'done']).optional().describe('A goal only: done when it is finished (it stays on record, listed apart); active reopens it'),
  })).optional(),
  remove: z.array(z.string().min(1)).optional().describe('Ids of goals or outcomes to drop'),
  goal: z.object({
    id: goalRef,
    spec: z.string().min(1).describe('The whole spec of the goal, at most 4,000 characters and 7 criteria'),
    version: z.number().int().describe('One more than the spec has now (1 for the first)'),
    directive: z.string().min(1).optional().describe('The user\'s whole message, exactly as the spec\'s `Directive: "..."` holds it: it marks where their words end, so labels, criteria and quote marks inside them are never read as the spec\'s'),
  }).optional(),
  ascertain: z.array(z.object({
    goal: goalRef,
    text: z.string().min(1).describe('The whole ascertained directive after this revision (what the user means, as the team has learned it), at most 1,500 characters; the verbatim directive in the spec is never changed by it'),
    implied: z.array(z.string().min(1)).optional().describe('The concepts the user\'s words imply, one short line each (at most 7); leave it out to keep the current ones, send an empty list to clear them'),
    kind: z.enum(ASCERTAIN_KINDS).describe('What moved it: climb (the first draft, with the spec), answer (a question the user answered), research or finding (a researcher\'s or member\'s result), criterion, user (their own words, also to undo a revision)'),
    ref: z.string().optional().describe('answer: the question (Q2); criterion: its id (C3); research or finding: the member, task or report it came from'),
    quote: z.string().optional().describe('user: their own words, verbatim'),
    note: z.string().optional().describe('What changed, in a few words'),
  })).optional(),
  ascertainPending: z.array(z.object({
    goal: goalRef,
    decision: z.enum(['confirm', 'drop']).describe('confirm: apply the proposed revision, after the user said yes to it in the conversation (the plugin checks their yes); drop: throw it away (the user said no)'),
  })).optional().describe('What to do with a revision of an ascertained directive that waits for the user, one per goal'),
  ask: z.array(z.object({
    goal: goalRef,
    key: z.enum(QUESTION_KEYS).describe('One of the fixed keys; "other" for anything else'),
    text: z.string().min(1).describe('The question, in a sentence'),
    proposed: z.string().min(1).describe('The answer you are assuming'),
    cost: z.enum(['high', 'med', 'low']).describe('Rework if wrong times how hard it is to undo'),
    needAt: z.string().optional().describe('The task or step that depends on the answer'),
  })).optional(),
  asked: z.array(z.object({ goal: goalRef, key: z.string().min(1).describe('The question\'s key, or its id (Q3) when a goal has several "other"') })).optional(),
  close: z.array(z.object({
    goal: goalRef,
    key: z.string().min(1).describe('The question\'s key, or its id (Q3)'),
    status: z.enum(['answered', 'assumed', 'dropped']),
    answer: z.string().optional().describe('answered: the answer'),
    quote: z.string().optional().describe('answered: the user\'s own words, verbatim'),
    scope: scope.optional().describe('answered: only this goal, or the whole project (the default)'),
  })).optional(),
  note: z.array(z.object({
    section: z.enum(MEMORY_SECTIONS as [string, ...string[]]),
    text: z.string().min(1),
    quote: z.string().optional().describe('The user\'s own words, verbatim; required except for the glossary'),
    goal: z.string().optional(),
    key: z.enum(QUESTION_KEYS).optional(),
    scope,
  })).optional(),
  forget: z.array(z.object({ section: z.enum(MEMORY_SECTIONS as [string, ...string[]]), id: z.string().min(1).describe('A1, P1, L1, W1') })).optional(),
  why: z.string().optional().describe('Why, in a few words: recorded with the change'),
});

export const projectDescription = [
  'Orchestrator only. The project behind the team\'s work: PROJECT.md (its context, goals and the outcomes it expects), goals/G<n>.md (a goal\'s spec and question queue) and project/memory.md (what the user said that outlasts a goal). Record them from the user\'s request before launching members, and keep them current when the user changes them or the work shows they should change. No yes from the user is needed.',
  'With no input it reads: PROJECT.md, then the preferences, the glossary, the answers still in scope and the goal files; it also counts as one turn, and a question asked and not closed after two further reads becomes assumed.',
  '`context` replaces the context (empty clears it; about 3,000 characters is advised); `add` takes [{kind: goal|outcome, text}]; `change` takes [{id, text, status}] (G1, O2): text is the new wording, `status` is active (the default) or done for a goal, to mark a finished goal done or reopen it (a done goal stays in PROJECT.md, listed apart); `remove` takes ids.',
  '`goal` takes {id, spec, version, directive}: it replaces the goal\'s whole spec, and version must be one more than the spec has (a rejected call says the current version and the spec\'s hash); `directive` is the user\'s whole message exactly as the spec\'s Directive: "..." holds it, which marks where their words end (without it the quote marks are guessed, and an `ascertain` criterion source is refused).',
  '`ascertain` takes [{goal, text, implied, kind, ref, quote, note}]: it sets or revises the goal\'s ascertained directive (the user\'s meaning as the team has learned it, beside the verbatim directive in the spec, which it never changes); the first has kind climb, a later one names its source (answer: the closed question; criterion: its id; research or finding: the member, task or report; user: their own words), and each is a new version. On a team that is not on autopilot a revision is only kept as a proposal, waiting for the user: `ascertainPending` {goal, decision: confirm|drop} settles it after their yes.',
  '`ask` queues questions [{goal, key, text, proposed, cost, needAt}]: key is one of the fixed keys (loss-acceptable, who-are-users, goal-priority, merge-without-me, irreversible-fork, scale) or other; a question the memory already answers is refused with the answer. `asked` marks queued questions as put to the user now [{goal, key}] (at most 3 per call). `close` ends a question [{goal, key, status: answered|assumed|dropped, answer, quote, scope}]; an answer needs the user\'s own words in quote and goes to the memory.',
  '`note` appends to the memory [{section: answers|preferences|lessons|glossary, text, quote, goal, key, scope: goal|project}]; `forget` removes an entry [{section, id}]; `why` records the reason, in a few words. In `goal`, `ask`, `asked`, `close` and `note`, a goal is its id, or "new" for the goal added in the same call.',
].join(' ');

/** Revisions that were proposed for the user before the team left manual (or before the orchestrator answered them itself): under supervised and autopilot they are the orchestrator's to settle. */
const leftWaiting = (project: Project | undefined): string[] => Object.keys(project?.goalFiles ?? {}).filter(id => goalFileOf(project!, id)?.ascertainedPending);
const settleItself = (ids: string[]) => `A proposed revision of an ascertained directive is still waiting (${ids.join(', ')}): this team is not on manual, so it is yours to settle, not the user's. Do not put its question to the user: call ${PROJECT_TOOL} with ascertainPending {goal, decision: confirm} (one goal per call; decision drop if it is wrong) and tell the user in one line with its source. `;

export function projectUpdateTool(store: TeamStore, identity: Identity = new Identity({ store }), now: () => Date = () => new Date()) {
  return defineAgentTool({
    name: PROJECT_TOOL,
    title: 'Update the project',
    description: projectDescription,
    input: projectInput,
    execute: async (input, context) => {
      const caller = await orchestratorCaller(identity, PROJECT_TOOL, context);
      if (failed(caller)) return caller;
      const { team } = caller;
      const at = now().toISOString();
      const reading = ['context', 'add', 'change', 'remove', 'goal', 'ascertain', 'ascertainPending', 'ask', 'asked', 'close', 'note', 'forget'].every(field => (input as Record<string, unknown>)[field] === undefined);
      let did: string[] = [];
      let assumed: string[] = [];
      let error: string | undefined;
      let carried: AnswerKnown | undefined;
      let saved: ReturnType<typeof store.update>;
      // The orchestrator answers a revision of an ascertained directive itself under supervised (the default) and autopilot: it applies at once.
      // Only under manual it waits as a proposal, and only the user's yes (read from the orchestrator's conversation, as for approve_team) lets it in.
      const auto = team.charter?.approval !== 'manual' || (team.orchestrator === undefined && readTeamMeta(context.agent.metadata as never)?.unattended === true);
      const confirming = (input.ascertainPending ?? []).filter(d => d.decision === 'confirm').map(d => d.goal.toUpperCase());
      let confirmedBy: string | undefined;
      let confirmedRef: { goal: string; pending: string } | undefined;
      if (confirming.length && !auto) {
        if (confirming.length > 1) return { isError: true, text: 'Not changed: confirm one goal at a time: a yes answers one question, so each revision is put to the user and confirmed on its own.' };
        const goal = confirming[0]!;
        const pending = goalFileOf(team.project ?? emptyProject(), goal)?.ascertainedPending;
        if (pending) {
          const { orchestrator } = team;
          const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
          // The yes must be the user's typed reply to this revision's own question, put to them as the orchestrator's last message before it.
          const confirmation = await confirmedByUser(typedOnly(context.paseo), context.agent.id, [pending.askRef], boundary, undefined, team.ascertainConfirmedBy, {
            tool: `${PROJECT_TOOL} with ascertainPending confirm`,
            question: pending.question,
            ask: `Put this question to the user word for word, as a message of its own with nothing before or after it, then end your turn: ${pending.question}`,
          });
          if (!confirmation.ok) return { isError: true, text: `Not changed: ${confirmation.reason}` };
          confirmedBy = confirmation.anchor;
          confirmedRef = { goal, pending: JSON.stringify(pending) };
        }
      }
      try {
        saved = store.update(team.id, current => {
          const copy = structuredClone(current.project ?? emptyProject());
          try {
            if (confirmedBy && current.ascertainConfirmedBy === confirmedBy) throw new Error('that yes of the user already confirmed a revision. Ask them again.');
            if (confirmedRef && JSON.stringify(goalFileOf(copy, confirmedRef.goal)?.ascertainedPending) !== confirmedRef.pending) throw new Error(`${confirmedRef.goal}'s proposed revision changed while the user's reply was read. Put its new question to the user.`);
            if (reading) assumed = tickRead(copy, at);
            else did = applyProjectUpdate(copy, input as Parameters<typeof applyProjectUpdate>[1], at, { holdAscertain: !auto });
          } catch (thrown) {
            error = (thrown as Error).message;
            if (thrown instanceof AnswerKnown) carried = thrown;
            return;
          }
          if (confirmedBy) current.ascertainConfirmedBy = confirmedBy;
          if (did.length || assumed.length || (reading && usesFiles(copy))) current.project = copy;
        });
        // An answer that was asked for again is carried: it counts as used (and stays in the always-read set).
        if (carried) store.update(team.id, current => { if (current.project) touchEntry(current.project, (carried as AnswerKnown).entryId); });
      } catch (thrown) {
        if (thrown instanceof TeamBusyError) return { isError: true, text: `Not changed: ${thrown.message}` };
        throw thrown;
      }
      if (error) return { isError: true, text: `Not changed: ${error}` };
      if (!saved) return { isError: true, text: `Team ${team.name} is not recorded.` };
      if (reading) {
        const left = auto ? leftWaiting(saved.project) : [];
        return { text: `${assumed.length ? `Assumed since you last read it: ${assumed.join('; ')}.\n\n` : ''}${left.length ? `${settleItself(left)}\n\n` : ''}${store.projectFilePath(team.id)}:\n\n${renderRead(saved)}` };
      }
      for (const line of goalStatusLines(did)) appendHistory(store.folder(team.id), team.name, `${line}${input.why?.trim() ? ` (${input.why.trim().replace(/\s+/g, ' ').slice(0, 120)})` : ''}`, now());
      const project = saved.project!;
      const queued = Object.keys(project.goalFiles ?? {}).flatMap(id => (goalFileOf(project, id)?.questions ?? []).filter(q => q.status === 'open' || q.status === 'asked').map(q => `${id} ${q.id} ${q.key} [${q.status === 'open' ? 'queued' : 'asked'}]`));
      const proposed = Object.keys(project.goalFiles ?? {}).flatMap(id => { const pending = goalFileOf(project, id)?.ascertainedPending; return pending && pending.proposedAt === at ? [`${id}: ${pending.question}`] : []; });
      const waiting = proposed.length
        ? `A revision of an ascertained directive waits for the user (the team is on manual). Put its question to the user word for word, as a message of its own with nothing before or after it (one message per goal), and end your turn: ${proposed.join(' | ')}. After their yes call ${PROJECT_TOOL} with ascertainPending {goal, decision: confirm}, one goal per call (decision drop if they say no). `
        : '';
      // The revision was the orchestrator's to answer (supervised or autopilot): it is in force now, and the user is told in one line with its source.
      const applied = auto && ((input.ascertain?.length ?? 0) > 0 || (input.ascertainPending ?? []).some(d => d.decision === 'confirm')) && did.some(line => / ascertained v\d+ \(/.test(line))
        ? 'The ascertained directive is in force now: tell the user in one line with its source ("ascertained v<n> from <source>: <the change>"). '
        : '';
      const left = auto ? leftWaiting(project) : [];
      const long = input.context !== undefined && input.context.trim().length > CONTEXT_ADVISED
        ? `The context is ${input.context.trim().length} characters; about ${CONTEXT_ADVISED} is advised. Keep the detail in the goal specs and the memory. `
        : '';
      // The description is frozen (a running opencode server has bound it): what a write answers is told here, in the result, and in the README.
      return {
        text: `${did.length ? `Project updated: ${did.join(', ')}. ` : ''}${applied}${waiting}${left.length ? settleItself(left) : ''}${long}${queued.length ? `Open questions: ${queued.join('; ')}. ` : ''}(The project is not echoed: call ${PROJECT_TOOL} with no input to read it.)`,
      };
    },
  });
}
