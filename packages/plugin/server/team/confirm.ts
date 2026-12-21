// The user's yes to a team (design 6.3), checked by the plugin and not left to the orchestrator.
//
// A permission prompt cannot be the gate: Claude and Codex ask before a plugin tool, but opencode raises no permission
// request for one at all, and the gate must be the same on all three. So `approve_team` reads the orchestrator's
// conversation and approves only when the user, after the orchestrator put the team to them, said yes in their own words.
// The orchestrator cannot supply that: its own messages are not the user's, and the prompts the plugin queues start with a
// marker (PLUGIN_PROMPT) that is never taken for the user.
import { truncate } from '../shared';
import type { PaseoApi } from '@getpaseo/client';
import type { Explicit } from './explicit';
import { PLUGIN_PROMPT } from './permissions';
import { APPROVE_TOOL } from './prompt';

/**
 * `anchor`: the id of the user's message that approved, as the timeline holds it (the charter keeps it, so a message approves once).
 * `byRequest`: that message was the user's own explicit request, not a yes to a proposal.
 */
export type Confirmation = { ok: true; reply: string; anchor: string; byRequest?: boolean } | { ok: false; reason: string };

const YES = /\b(yes|yep|yeah|yup|y|ok|okay|approve[ds]?|approval|go ahead|go for it|do it|sure|lgtm|looks good|sounds good|proceed|confirm(?:ed)?|ship it|let'?s go|start it)\b/i;
const NO = /^\s*(?:no|nope|nah|don'?t|do not|stop|wait|hold on|cancel|not yet)\b/i;

/** Whether a message from the user reads as a yes (a "no ..." at the start wins over a "yes" later in it). */
const isYes = (text: string) => YES.test(text) && !NO.test(text);

/**
 * The yes a structured permission question needs (D253): the whole reply says yes and nothing else. Every word of it must be a yes or a
 * plain filler around one ("yes", "yes, go ahead", "ok please", "I approve"); anything else in it ("not sure", "let me think", "maybe later",
 * "yes but only reads", "approve what?") is no yes, so an undecided, hedged, conditional or refusing reply never grants. Fails closed: the
 * orchestrator asks again. The ordinary team approval keeps its own, wider `isYes`.
 */
const YES_WORDS = new Set(['yes', 'yep', 'yeah', 'yup', 'y', 'ok', 'okay', 'sure', 'approve', 'approved', 'allow', 'allowed', 'grant', 'granted', 'proceed', 'confirm', 'confirmed', 'lgtm', 'agreed', 'agree', 'fine', 'definitely', 'absolutely', 'certainly', 'correct']);
const FILLER_WORDS = new Set(['go', 'ahead', 'do', 'it', 'this', 'that', 'please', 'thanks', 'thank', 'you', 'i', 'looks', 'sounds', 'good', 'great', 'ship', 'lets', 'let\u2019s', 'for', 'of', 'course', 'then', 'now', 'the', 'request', 'is', 'are', 'all', 'right', 'with', 'me']);
const STRICT_YES_MAX_WORDS = 8;
export const isClearYes = (text: string): boolean => {
  const words = text.toLowerCase().replace(/['\u2018\u2019]/g, '').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > STRICT_YES_MAX_WORDS) return false;
  if (text.includes('?')) return false;
  const said = words.some(word => YES_WORDS.has(word)) || /\b(go ahead|looks good|sounds good|do it|ship it|go for it)\b/.test(words.join(' '));
  return said && words.every(word => YES_WORDS.has(word) || FILLER_WORDS.has(word));
};

interface Entry {
  item: { type: string; text?: string; messageId?: string; clientMessageId?: string };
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
  /** The user message that started the adoption (`orchestrator.requestAnchor`): the one earlier message an explicit request may be. */
  anchorMessageId?: string;
}

/** Whether an entry was written after the session was adopted; with no boundary (a session that was never imported), all of them were. */
export function afterAdoption(entry: Entry, boundary?: AdoptionBoundary): boolean {
  if (!boundary) return true;
  return boundary.seq !== undefined && typeof entry.seqStart === 'number' && entry.seqStart > boundary.seq;
}

/**
 * How the user's own request can approve without a proposal: `check` decides whether a message is an explicit request for exactly
 * what the tool was asked to record (`explicit.ts`). `lastOnly`: only the user's latest message counts (an amendment: the request
 * that approved the team cannot approve a change to it). `after`: the id of the message that approved the last time; it and
 * everything before it is spent.
 */
export interface ImpliedApproval {
  check: (text: string) => Explicit;
  lastOnly?: boolean;
}

/** The id an entry is anchored by: the message id when Paseo gave one, else its position in the timeline. */
const anchorOf = (entry: Entry): string => entry.item.messageId ?? entry.item.clientMessageId ?? `seq:${entry.seqStart ?? '?'}`;

/**
 * The user's own request as approval, when no proposal and "yes" came: the last message the user wrote after the adoption, or the
 * message the adoption started from (`boundary.anchorMessageId`), is an explicit request for exactly this team (`explicit.ts`), and
 * nothing the user wrote after it takes it back. The plugin picks the message from the timeline; the model supplies none.
 */
function approvedByRequest(entries: Entry[], live: Entry[], boundary: AdoptionBoundary | undefined, implied: ImpliedApproval): { ok: true; reply: string; anchor: string } | { ok: false; reason: string } {
  const typed = (entry: Entry) => (entry.item.type === 'user_message' && typeof entry.item.text === 'string' && !PLUGIN_PROMPT.test(entry.item.text.trimStart()) ? entry.item.text : undefined);
  const lastLive = [...live].reverse().find(entry => typed(entry) !== undefined);
  const first = !implied.lastOnly && boundary?.anchorMessageId ? entries.find(entry => typed(entry) !== undefined && [entry.item.messageId, entry.item.clientMessageId].includes(boundary.anchorMessageId)) : undefined;
  const reasons: string[] = [];
  for (const candidate of [lastLive, first]) {
    if (!candidate) continue;
    const text = typed(candidate)!;
    const later = live.filter(entry => (entry.seqStart ?? 0) > (candidate.seqStart ?? 0) && typed(entry) !== undefined);
    if (later.some(entry => NO.test(typed(entry)!))) { reasons.push('the user wrote a "no" after it'); continue; }
    const verdict = implied.check(text);
    if (verdict.ok) return { ok: true, reply: text, anchor: anchorOf(candidate) };
    reasons.push(verdict.reason);
  }
  return { ok: false, reason: reasons.length ? `The user's request is not explicit enough to approve this team without a proposal (${[...new Set(reasons)].join('; ')}).` : '' };
}

/** What the refusals say: the tool to call again, and what to put to the user (default: the team, for approve_team). */
export interface ConfirmWording {
  tool: string;
  ask?: string;
  /**
   * The exact question the plugin recorded (member, service, request id, scope, ref). The user's yes counts only as the first real reply
   * after the latest message of the orchestrator's that is this question and nothing else (only markup and spacing are ignored): a
   * message that only mentions the ref, or a draft that quotes the question among other text, is no question. The reply must be a clear
   * yes (`isClearYes`): a refusal answers the question, so a later yes does not.
   */
  question?: string;
}

/** A question compared apart from the markup and spacing the orchestrator's chat adds (bold, quotes, line breaks). */
export const plain = (text: string) => text.toLowerCase().replace(/[*_`"'\u2018\u2019\u201c\u201d>]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Whether the user said yes to this team: the last thing the user wrote to the orchestrator is a yes, and before it the
 * orchestrator wrote something that names the team (one of `names`). Stateless, so a retry after the user's yes just passes.
 * For an adopted session (`boundary`), only what was written after it was adopted counts: its imported history is ignored, so an
 * old mention of a template and an old "yes" can never approve a team.
 */
export async function confirmedByUser(paseo: PaseoApi, agentId: string, names: readonly string[], boundary?: AdoptionBoundary, implied?: ImpliedApproval, spent?: string, wording: ConfirmWording = { tool: APPROVE_TOOL }): Promise<Confirmation> {
  if (boundary && boundary.seq === undefined) {
    return { ok: false, reason: `This team has no record of where the adopted session's earlier conversation ends, so nothing in it can count as the user's yes. Run \`agent-teams team attach\` to record it, then put the proposal to the user again.` };
  }
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 400 });
  const all = ([...(page.entries as unknown as Entry[])]).sort((a, b) => (a.seqStart ?? 0) - (b.seqStart ?? 0));
  // `spent`: a message that already approved something. It and what came before it cannot approve again, nor can a proposal made before it.
  const spentAt = spent ? all.findIndex(entry => anchorOf(entry) === spent) : -1;
  const entries = all.filter((entry, index) => afterAdoption(entry, boundary) && index > spentAt);
  const spoken = (entry: Entry, type: string) => (entry.item.type === type && typeof entry.item.text === 'string' ? entry.item.text : undefined);

  let reply = -1;
  entries.forEach((entry, index) => {
    const text = spoken(entry, 'user_message');
    if (text !== undefined && !PLUGIN_PROMPT.test(text.trimStart())) reply = index;
  });
  const wanted = names.map(name => name.toLowerCase()).filter(Boolean);
  const asked = wording.question !== undefined ? plain(wording.question) : undefined;
  if (asked !== undefined) {
    // The structured question: the latest message that holds it in full, and the first real reply after that message is the answer.
    let at = -1;
    entries.forEach((entry, index) => {
      const text = spoken(entry, 'assistant_message');
      if (text !== undefined && plain(text) === asked) at = index;
    });
    reply = -1;
    if (at >= 0) {
      for (let index = at + 1; index < entries.length; index++) {
        // Another message of the orchestrator's between the question and the reply: the reply answers that one, not the question.
        if (spoken(entries[index]!, 'assistant_message') !== undefined) break;
        const text = spoken(entries[index]!, 'user_message');
        if (text !== undefined && !PLUGIN_PROMPT.test(text.trimStart())) { reply = index; break; }
      }
    }
  }
  const said = entries.slice(0, Math.max(reply, 0)).filter(entry => spoken(entry, 'assistant_message') !== undefined);
  const proposed = asked !== undefined ? reply >= 0 : said.some(entry => {
    const text = spoken(entry, 'assistant_message')?.toLowerCase();
    return text !== undefined && wanted.some(name => text.includes(name));
  });

  const yes = asked !== undefined ? isClearYes : isYes;
  const unproposed = reply < 0 || !proposed;
  const impliedByRequest = implied && (unproposed || !yes(spoken(entries[reply], 'user_message')!)) ? approvedByRequest(all, entries, boundary, implied) : undefined;
  if (impliedByRequest?.ok) return { ...impliedByRequest, byRequest: true };
  const why = impliedByRequest?.reason ? ` ${impliedByRequest.reason} If the request is unclear, ask the one thing that is.` : '';

  if (unproposed) {
    return { ok: false, reason: `The user has not been asked yet. ${wording.ask ?? `Tell the user in the conversation who is on ${names[0] ?? 'the team'} and what you would change, ask whether to go ahead, then end your turn.`} Call ${wording.tool} again after they answer.${why}` };
  }
  const text = spoken(entries[reply], 'user_message')!;
  if (!yes(text)) {
    return { ok: false, reason: `The user's last message is not a yes: "${truncate(text, 160)}". Answer what they said, change the proposal if they asked, and ask again; call ${wording.tool} only after a clear yes.${why}` };
  }
  return { ok: true, reply: text, anchor: anchorOf(entries[reply]) };
}
