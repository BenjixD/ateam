// The user's yes to a team (design 6.3), checked by the plugin and not left to the orchestrator.
//
// A permission prompt cannot be the gate: Claude and Codex ask before a plugin tool, but opencode raises no permission
// request for one at all, and the gate must be the same on all three. So `approve_team` reads the orchestrator's
// conversation and approves only when the user, after the orchestrator put the team to them, said yes in their own words.
// The orchestrator cannot supply that: its own messages are not the user's, and the prompts the plugin queues start with a
// marker (PLUGIN_PROMPT) that is never taken for the user.
import { truncate } from '../shared';
import type { PaseoApi } from '@getpaseo/client';
import { PLUGIN_PROMPT } from './permissions';
import { APPROVE_TOOL } from './prompt';

export type Confirmation = { ok: true; reply: string } | { ok: false; reason: string };

const YES = /\b(yes|yep|yeah|yup|y|ok|okay|approve[ds]?|approval|go ahead|go for it|do it|sure|lgtm|looks good|sounds good|proceed|confirm(?:ed)?|ship it|let'?s go|start it)\b/i;
const NO = /^\s*(?:no|nope|nah|don'?t|do not|stop|wait|hold on|cancel|not yet)\b/i;

/** Whether a message from the user reads as a yes (a "no ..." at the start wins over a "yes" later in it). */
export const isYes = (text: string) => YES.test(text) && !NO.test(text);

interface Entry {
  item: { type: string; text?: string };
  seqStart?: number;
  timestamp?: string;
}

/**
 * Where an adopted session's own history ends: its imported past is the user's earlier conversation, and nothing in it counts as
 * a proposal or a yes. `seq` is `team.orchestrator.boundarySeq`, the newest timeline sequence number at adoption. A boundary
 * with no `seq` is a record that has none: nothing counts, since there is no way to tell old from new.
 */
export interface AdoptionBoundary {
  seq?: number;
}

/** Whether an entry was written after the session was adopted; with no boundary (a session that was never imported), all of them were. */
export function afterAdoption(entry: Entry, boundary?: AdoptionBoundary): boolean {
  if (!boundary) return true;
  return boundary.seq !== undefined && typeof entry.seqStart === 'number' && entry.seqStart > boundary.seq;
}

/**
 * Whether the user said yes to this team: the last thing the user wrote to the orchestrator is a yes, and before it the
 * orchestrator wrote something that names the team (one of `names`). Stateless, so a retry after the user's yes just passes.
 * For an adopted session (`boundary`), only what was written after it was adopted counts: its imported history is ignored, so an
 * old mention of a template and an old "yes" can never approve a team.
 */
export async function confirmedByUser(paseo: PaseoApi, agentId: string, names: readonly string[], boundary?: AdoptionBoundary): Promise<Confirmation> {
  if (boundary && boundary.seq === undefined) {
    return { ok: false, reason: `This team has no record of where the adopted session's earlier conversation ends, so nothing in it can count as the user's yes. Run \`agent-teams team attach\` to record it, then put the proposal to the user again.` };
  }
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 400 });
  const entries = ([...(page.entries as unknown as Entry[])]).filter(entry => afterAdoption(entry, boundary)).sort((a, b) => (a.seqStart ?? 0) - (b.seqStart ?? 0));
  const spoken = (entry: Entry, type: string) => (entry.item.type === type && typeof entry.item.text === 'string' ? entry.item.text : undefined);

  let reply = -1;
  entries.forEach((entry, index) => {
    const text = spoken(entry, 'user_message');
    if (text !== undefined && !PLUGIN_PROMPT.test(text.trimStart())) reply = index;
  });
  const wanted = names.map(name => name.toLowerCase()).filter(Boolean);
  const proposed = entries.slice(0, Math.max(reply, 0)).some(entry => {
    const text = spoken(entry, 'assistant_message')?.toLowerCase();
    return text !== undefined && wanted.some(name => text.includes(name));
  });

  if (reply < 0 || !proposed) {
    return { ok: false, reason: `The user has not been asked yet. Tell the user in the conversation who is on ${names[0] ?? 'the team'} and what you would change, ask whether to go ahead, then end your turn. Call ${APPROVE_TOOL} again after they answer.` };
  }
  const text = spoken(entries[reply], 'user_message')!;
  if (!isYes(text)) {
    return { ok: false, reason: `The user's last message is not a yes: "${truncate(text, 160)}". Answer what they said, change the proposal if they asked, and ask again; call ${APPROVE_TOOL} only after a clear yes.` };
  }
  return { ok: true, reply: text };
}
