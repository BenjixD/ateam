// tell_user: an agent of an always-on team tells the user something: one inbox entry and one macOS notification. For a run that
// found nothing new nothing is called and the turn ends with no text; a call that says NO_REPLY anyway writes nothing. It only writes to the local inbox: it posts nothing outside.
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import type { Identity } from '../team/identity';
import { isTerminalAttached } from './attached';
import { isNoReply, NO_REPLY, type Teller } from './tell';

export const TELL_TOOL = 'tell_user';

export const tellDescription = [
  'Tells the user something they must know or decide, from a team that runs without a terminal: it adds an entry to the user\'s inbox (~/.agent-teams/inbox.jsonl) and shows a macOS notification. It posts nothing anywhere else.',
  `\`title\` is one line (what happened), \`text\` a sentence or two (what the user should do or know), \`url\` the link to open (a PR, a thread), \`kind\` one word (pr, watch, budget, notice; default notice).`,
  `When a run finds nothing new, do not call this tool. A call whose title or text is ${NO_REPLY} writes nothing. The same entry still unread is not written twice.`,
].join('\n');

/** Appended to the result of an always-on orchestrator's call that told the user: the turn's reply is what the user reads in the session. Other callers' receipts are unchanged. */
export const STATE_IT = `Now end your turn with one line stating this notice; a turn that told the user something never ends silently.`;

/** Appended, for an always-on orchestrator only, to the result of a call that delivered nothing: such a call does not make the turn one that told the user. */
export const NOTHING_DELIVERED = 'This call delivered no notice: if nothing else was told this turn, end the turn with no text at all.';

export const tellInput = z.object({
  title: z.string().describe('One line: what happened'),
  text: z.string().optional().describe('A sentence or two: what the user should do or know'),
  url: z.string().optional().describe('A web address to open, such as the pull request'),
  kind: z.string().optional().describe('One word: pr, watch, budget, notice (default)'),
});

/** Where a team's terminal marker is, to tell whether the user is looking at its orchestrator. */
export interface TellTerminal {
  folder: (teamId: string) => string;
  attached?: (folder: string) => boolean;
}

export function tellUserTool(identity: Identity, teller: Pick<Teller, 'tell'>, terminal?: TellTerminal) {
  return defineAgentTool({
    name: TELL_TOOL,
    title: 'Tell the user',
    description: tellDescription,
    input: tellInput,
    execute: async (input, context) => {
      const principal = await identity.resolve(context.paseo, context.agent);
      if (!principal) return { isError: true, text: `${TELL_TOOL} is for the agents of a team.` };
      const who = principal.team;
      const endTurn = principal.kind === 'orchestrator' && who.alwaysOn ? ` ${STATE_IT}` : '';
      // The orchestrator's own call is on the screen of the terminal attached to it: that is the delivery. A member's is not.
      // A blank call tells nobody anything, attached or not: an always-on orchestrator gets the same "nothing delivered" result as without a terminal.
      const blank = who.alwaysOn && !input.title.trim() && !input.text?.trim();
      if (principal.kind === 'orchestrator' && terminal && !blank && !isNoReply(input.title) && !isNoReply(input.text) && (terminal.attached ?? isTerminalAttached)(terminal.folder(who.id))) {
        return { text: `Shown to the user in the attached terminal: no inbox entry or notification written.${endTurn}` };
      }
      const result = await teller.tell({ team: who.id, name: who.name, kind: input.kind ?? 'notice', title: input.title, text: input.text, url: input.url });
      if (result.written) return { text: `Told the user (inbox entry written${result.notified && result.notified !== 'failed' ? `, notification ${result.notified === 'off' ? 'off' : 'shown'}` : ''}).${endTurn}` };
      const quiet = principal.kind === 'orchestrator' && who.alwaysOn ? ` ${NOTHING_DELIVERED}` : '';
      if (result.skipped === 'no-reply') return { text: quiet ? `Nothing written: there was nothing new.${quiet}` : 'NO_REPLY: nothing written.' };
      return { text: `${result.skipped === 'duplicate' ? 'The same entry is still unread in the inbox: not written again.' : 'Nothing to tell: the title and text are empty.'}${quiet}` };
    },
  });
}
