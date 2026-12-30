// The user's yes to a team, checked by the plugin and not left to the orchestrator.
//
// A permission prompt cannot be the gate: Claude and Codex ask before a plugin tool, but opencode raises no permission
// request for one at all, and the gate must be the same on all three. So `approve_team` reads the orchestrator's
// conversation and approves only when the user, after the orchestrator put the team to them, said yes in their own words.
// The orchestrator cannot supply that: its own messages are not the user's, and the prompts the plugin queues start with a
// marker that is never taken for the user.
import { truncate } from '../shared';
import type { PaseoApi } from '@getpaseo/client';
import type { Explicit } from './explicit';
import { userText } from './permissions';
import { APPROVE_TOOL } from './prompt';

/**
 * `anchor`: the id of the user's message that approved, as the timeline holds it (the charter keeps it, so a message approves once).
 * `byRequest`: that message was the user's own explicit request, not a yes to a proposal.
 */
type Confirmation = { ok: true; reply: string; anchor: string; byRequest?: boolean } | { ok: false; reason: string };

const YES = /\b(yes|yep|yea|yeah|yup|y|ok|okay|approve[ds]?|approval|go ahead|go for it|do it|sure|lgtm|looks good|sounds good|proceed|confirm(?:ed)?|ship it|let'?s go|start it)\b/i;
const NO = /^\s*(?:no|nope|nah|don'?t|do not|stop|wait|hold on|cancel|not yet)\b/i;

/** Whether a message from the user reads as a yes (a "no ..." at the start wins over a "yes" later in it). */
export const isYes = (text: string) => YES.test(text) && !NO.test(text);

/**
 * The yes a structured permission question needs: a closed list. After trimming, lowercasing and dropping trailing punctuation
 * (and commas), the whole reply must be one of these bare affirmatives. Anything else, whatever words it adds ("yes, later", "yes after
 * lunch", "yes but only reads", "not sure", "approve what?"), is no yes and spends nothing: the orchestrator asks again. The ordinary
 * team approval keeps its own, wider `isYes`.
 */
const BARE_YES = new Set(['yes', 'y', 'yep', 'yea', 'yeah', 'yup', 'ok', 'okay', 'sure', 'approve', 'approved', 'allow', 'allowed', 'proceed', 'lgtm', 'go ahead', 'do it', 'yes please', 'yes go ahead', 'yes do it', 'ok go ahead', 'okay go ahead', 'sure go ahead', 'i approve', 'approve it']);
const isClearYes = (text: string): boolean => BARE_YES.has(text.toLowerCase().trim().replace(/[\s.,!;:]+$/, '').replace(/\s*,\s*/g, ' ').replace(/\s+/g, ' '));

/**
 * How a reply to a structured permission question reads. A yes is a reply that leads with an affirmative ("yes", "yes approve all of them",
 * "approve all", "yes approve coder 1", "ok go ahead"), is short, is not a question, and carries no qualifier (but, only, except, not, unless, later, wait ...):
 * "yes but only reads" is no yes. A no is a reply that leads with a refusal ("no", "don't", "deny", "cancel"). Anything else (a question, a remark,
 * hesitation) is neither: it is not a yes and does not end the asking. Who the yes names is the caller's to check (`mentioned`).
 */
const LEADING_YES = /^(?:yes|y|yep|yea|yeah|yup|ok|okay|sure|approved?|approves|allow(?:ed)?|proceed|lgtm|go ahead|do it|go for it|i approve|i allow|all (?:permissions |requests |permission requests )?(?:are )?(?:approved|allowed)|absolutely|definitely|certainly|of course|please do)\b/;
const LEADING_NO = /^(?:no|nope|nah|deny|denied|reject|rejected|cancel|never|don'?t|do not|stop|refuse)\b/;
const QUALIFIER = /\b(?:but|only|except|unless|instead|however|without|not|never|later|wait|hold|before|after|until|when|if|once|then|maybe|perhaps|probably|possibly|tomorrow|tonight|today|soon|eventually|might|unsure|think|guess|suppose|for now|in an? (?:hour|minute|day|while))\b|n't|\?/;
// What follows the leading word may not turn the reply into a question or a remark ("yes what is coder-1 doing", "ok so what does it do", "ok thanks",
// "okay got it"): those answer something else. A bare "ok", "okay" or "sure" is a yes only alone or when what follows is itself an approval ("ok go ahead").
const ASKS_AFTER = /^(?:yes|y|yep|yea|yeah|yup|ok|okay|sure|absolutely|definitely|certainly|of course)[\s,.!;:-]+(?:what|why|how|who|which|where|when|can|could|would|should|is|are|does|did|will|tell|explain|show)\b/;
const WEAK_YES = /^(?:ok|okay|sure)\b[\s,.!]*(.*)$/;
const APPROVAL_AFTER = /^(?:yes|yep|yea|yeah|go ahead|do it|go for it|approve|approved|allow|allowed|proceed|please|all\b|that works|with that)\b/;
const REFUSES = /\b(?:no|nope|nah|defer(?:red)?|postpone[ds]?|delay(?:ed)?|pause[ds]?|decline[ds]?|deny|denied|refuse[ds]?|reject(?:ed)?|cancel(?:led)?|stop|abort|skip|ignore|leave|keep|neither|none|nothing|instead|rather)\b|n't/;
// What an option that reads as a yes may say about itself: nothing, or only that it is an approval. A description that names a member, a scope or a condition is not read as part of the yes.
const PLAIN_YES = /^(?:(?:yes|ok|okay|sure|approve|approved|approves|allow|allowed|proceed|go ahead|do it|go for it|please|all|it|that|this|them|these|everything|and|the|a|request|requests|permission|permissions|change|changes|team|amendment|proposal|plan)\b[\s,.!;:-]*)*$/;
// The text of a click that is not one clear answer: it carries no label, so no reader of replies can find a yes (or a name) in it.
const UNCLEAR = 'Unclear choice';
// A label that is no yes still must not carry doubt or a deferral for the wide reader of a typed "yes" (`isYes`) to find a yes in it ("Not sure", "Maybe later").
const DOUBT = /\b(?:not|never|no|unsure|defer(?:red)?|postpone[ds]?|delay(?:ed)?|later|pause[ds]?|hold|wait|maybe|perhaps|undecided)\b|n't/;
const REPLY_MAX = 160;
const squash = (text: string) => text.toLowerCase().trim().replace(/[\s]+/g, ' ');

export const replyKind = (text: string): 'yes' | 'no' | 'other' => {
  const t = squash(text);
  if (t === '' || t.length > REPLY_MAX) return 'other';
  if (LEADING_NO.test(t)) return 'no';
  if (!LEADING_YES.test(t) || QUALIFIER.test(t) || ASKS_AFTER.test(t)) return 'other';
  const weak = WEAK_YES.exec(t);
  return weak && weak[1] !== '' && !APPROVAL_AFTER.test(weak[1]!) ? 'other' : 'yes';
};

/** The labels a reply names, longest label first so that `coder-12` is not read as `coder-1`; a label may be written with a space or without its dash ("coder 1"). */
export function mentioned(text: string, labels: readonly string[]): string[] {
  let rest = ` ${text.toLowerCase()} `;
  const found: string[] = [];
  for (const label of [...labels].sort((a, b) => b.length - a.length)) {
    const parts = label.toLowerCase().split(/[-_ ]+/).filter(Boolean).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (parts.length === 0) continue;
    const pattern = new RegExp(`(?<![a-z0-9])${parts.join('[-_ ]?')}(?![a-z0-9])`, 'g');
    if (pattern.test(rest)) { found.push(label); rest = rest.replace(pattern, ' '); }
  }
  return found;
}

interface Entry {
  item: { type: string; text?: string; messageId?: string; clientMessageId?: string; name?: string; callId?: string; status?: string; error?: unknown; detail?: { input?: unknown }; metadata?: { answers?: unknown }; agentMessage?: { text?: unknown; sender?: { id?: unknown; label?: unknown; name?: unknown } } };
  seqStart?: number;
  timestamp?: string;
}

/**
 * What a click says to every reader of consent, from the whole chosen option: `yes` (the label, which the typed-reply readers read as the yes it is), `no` (the word
 * No), or nothing clear (`UNCLEAR`, which carries no word of the label). One selection only. A refusal is clear. A yes must carry nothing that limits, refuses or defers
 * it, in its label or its description; for the plugin's exact question it is also nothing but a bare yes with a plain description, so that no scope the user cannot be
 * shown in the question's own words rides on a click. Any other label ("Show approval details", "Not sure", a name) is no answer.
 */
function clickOf(labels: string[], descriptions: string[]): string {
  if (labels.length !== 1) return UNCLEAR;
  const label = labels[0]!;
  const kind = replyKind(label);
  if (kind === 'no') return 'No';
  if (kind !== 'yes') return UNCLEAR;
  const body = squash(label.replace(LEADING_YES, ''));
  if (REFUSES.test(body) || QUALIFIER.test(body) || DOUBT.test(body)) return UNCLEAR;
  return isClearYes(label) && descriptions.every(text => PLAIN_YES.test(squash(text))) ? label : UNCLEAR;
}

/**
 * The user's answers to the `question` tool, read as the messages they stand for. The tool puts a question with options to the user and
 * the host returns what the user chose in `metadata.answers`, one list of chosen labels per question: a model cannot write that, so a
 * completed call with answers is the user's own word, as a typed reply is. Each answered question becomes the orchestrator's question
 * (its text alone: the plugin's exact question) followed by the user's reply (`clickOf` the chosen option: its label when that is a clear yes, `No` for a refusal, else `UNCLEAR`),
 * and goes through the same checks as typed text. A call that is pending, failed, dismissed or has no recorded answers adds nothing.
 * Options that were not chosen are never read.
 */
export function answeredQuestions(entries: Entry[]): Entry[] {
  const out: Entry[] = [];
  for (const entry of entries) {
    out.push(entry);
    const item = entry.item;
    const answers = item.metadata?.answers;
    const questions = (item.detail?.input as { questions?: unknown } | undefined)?.questions;
    if (item.type !== 'tool_call' || item.name !== 'question' || item.status !== 'completed' || item.error || typeof item.callId !== 'string' || item.callId === '' || !Array.isArray(answers) || !Array.isArray(questions)) continue;
    answers.slice(0, questions.length).forEach((chosen, index) => {
      const q = questions[index] as { question?: unknown; options?: unknown } | undefined;
      const labels = Array.isArray(chosen) ? chosen.filter((label): label is string => typeof label === 'string' && label.trim() !== '') : [];
      if (typeof q?.question !== 'string' || q.question.trim() === '' || labels.length === 0) return;
      const options = Array.isArray(q.options) ? (q.options as Array<{ label?: unknown; description?: unknown }>) : [];
      const described = (label: string) => options.filter(option => option?.label === label && typeof option.description === 'string').map(option => option.description as string);
      const at = { seqStart: entry.seqStart, timestamp: entry.timestamp };
      // A click is one clear choice, or it is no answer: several labels chosen where one of them is a yes or a no, or a yes whose own words (label or description) refuse, limit or put it off, read as neither.
      out.push({ ...at, item: { type: 'assistant_message', text: q.question, messageId: `question:${item.callId}:${index}:asked` } });
      out.push({ ...at, item: { type: 'user_message', text: clickOf(labels, labels.flatMap(described)), messageId: `question:${item.callId}:${index}` } });
    });
  }
  return out;
}

/**
 * Where an adopted session's own history ends: its imported past is the user's earlier conversation, and nothing in it counts as
 * a proposal or a yes. `seq` is `team.orchestrator.boundarySeq`, the newest timeline sequence number at adoption. A boundary
 * with no `seq` is a record that has none: nothing counts, since there is no way to tell old from new.
 */
interface AdoptionBoundary {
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
interface ImpliedApproval {
  check: (text: string) => Explicit;
  lastOnly?: boolean;
}

/** Who sent the latest yes that came as another agent's message after the user's last message (`reply`), named by its label or id; undefined when there is none. */
function agentYes(entries: Entry[], reply: number, yes: (text: string) => boolean): string | undefined {
  for (let index = entries.length - 1; index > reply; index--) {
    const item = entries[index]!.item;
    const message = item.type === 'tool_call' && item.name === 'agent_message' ? item.agentMessage : undefined;
    if (typeof message?.text !== 'string' || !yes(userText(message.text) ?? '')) continue;
    const sender = [message.sender?.label, message.sender?.name, message.sender?.id].find((value): value is string => typeof value === 'string' && value !== '');
    return sender ? `the agent ${sender}` : 'another agent';
  }
  return undefined;
}

/** The id an entry is anchored by: the message id when Paseo gave one, else its position in the timeline. */
const anchorOf = (entry: Entry): string => entry.item.messageId ?? entry.item.clientMessageId ?? `seq:${entry.seqStart ?? '?'}`;

/**
 * The user's own request as approval, when no proposal and "yes" came: the last message the user wrote after the adoption, or the
 * message the adoption started from (`boundary.anchorMessageId`), is an explicit request for exactly this team (`explicit.ts`), and
 * nothing the user wrote after it takes it back. The plugin picks the message from the timeline; the model supplies none.
 */
function approvedByRequest(entries: Entry[], live: Entry[], boundary: AdoptionBoundary | undefined, implied: ImpliedApproval): { ok: true; reply: string; anchor: string } | { ok: false; reason: string } {
  const typed = (entry: Entry) => (entry.item.type === 'user_message' && typeof entry.item.text === 'string' ? userText(entry.item.text) : undefined);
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

/** The newest earlier message of the user's before `before` that is a yes to what the orchestrator said last before it, with nothing the user wrote since taking it back. */
function earlierYes(entries: Entry[], before: number, spoken: (entry: Entry, type: string) => string | undefined, wording: ConfirmWording, yes: (text: string) => boolean): Confirmation | undefined {
  for (let index = before - 1; index >= 0; index--) {
    const text = spoken(entries[index]!, 'user_message');
    if (text === undefined) continue;
    const said = entries.slice(0, index).filter(entry => spoken(entry, 'assistant_message') !== undefined);
    const offered = said.length > 0 ? [spoken(said[said.length - 1]!, 'assistant_message')!] : [];
    if (!yes(text) || !(offered.length > 0 || wording.alone?.(text) === true) || !wording.covers!(offered, text)) continue;
    const later = entries.slice(index + 1).map(entry => spoken(entry, 'user_message')).filter((value): value is string => value !== undefined);
    if (later.some(value => NO.test(value)) || wording.earlier!.withdrawn(later)) return undefined;
    // A question the orchestrator put about the same change after that yes, which the user then answered (the next thing said, not a reply to a later question), is the newer word: a yes to "keep it" is no yes to the removal.
    const after = entries.slice(index + 1);
    if (after.some((entry, at) => { const said = spoken(entry, 'assistant_message'); return said !== undefined && said.includes('?') && wording.earlier!.reasked(said) && after.slice(at + 1).find(next => spoken(next, 'user_message') !== undefined || spoken(next, 'assistant_message') !== undefined)?.item.type === 'user_message'; })) return undefined;
    return { ok: true, reply: text, anchor: anchorOf(entries[index]!) };
  }
  return undefined;
}

/** What the refusals say: the tool to call again, and what to put to the user (default: the team, for approve_team). */
interface ConfirmWording {
  tool: string;
  ask?: string;
  /**
   * The exact question the plugin recorded (member, service, request id, scope, ref). The user's yes counts only as the first real reply
   * after the latest message of the orchestrator's that is this question and nothing else (only markup and spacing are ignored): a
   * message that only mentions the ref, or a draft that quotes the question among other text, is no question. The reply must be a clear
   * yes (`isClearYes`): a refusal answers the question, so a later yes does not.
   */
  question?: string;
  /** The question is the plugin's own exact permission question, and its tool reads a click on it as the user's reply. Without it a click on the question tool is never read. */
  clicks?: boolean;
  /** With `reads`: anything else the orchestrator says after the question, before it is put again, takes the user's replies from it (the question is answered right after it, or not at all). */
  closed?: boolean;
  /** For a structured `question`: what the user wrote after the reply (texts, oldest first) takes the yes back, so it no longer counts. */
  withdrawn?: (later: string[]) => boolean;
  /** Replaces the closed list of plain yeses that answers a structured `question`. */
  yes?: (text: string) => boolean;
  /**
   * Answers a structured `question` by how the user's replies read (`replyKind`), any reply after the question (the orchestrator may have talked in
   * between) while the requests still wait: the first reply that is a yes allows, the first that is a no refuses, anything else is skipped.
   */
  reads?: (text: string) => 'yes' | 'no' | 'other';
  /**
   * Replaces the default "an earlier message of the orchestrator's names one of `names`" with a check of the whole proposal against
   * the user's reply: the message the orchestrator wrote last before the reply, and the reply itself (what the user typed).
   */
  covers?: (said: string[], reply: string) => boolean;
  /** The reply holds the whole proposal in itself (it names a follow-up the orchestrator recorded), so `covers` runs even when the orchestrator said nothing before it. */
  alone?: (reply: string) => boolean;
  /**
   * The user's yes may be an earlier message, not only the latest: one the plugin finds in the timeline (never one the orchestrator reports), that no
   * later message of the user's has taken back. `withdrawn` gets what the user wrote after it; a "no" at the start of a later message always withdraws.
   * It is for a change the user said yes to and nobody has made yet: the yes that was spent by an earlier change is never found again.
   */
  earlier?: { withdrawn: (later: string[]) => boolean; reasked: (said: string) => boolean };
}

/** A question compared apart from the markup and spacing the orchestrator's chat adds (bold, quotes, line breaks); what sits in a double-quoted value (a model, a path, an id) is kept to the letter. */
export const plain = (text: string) =>
  text.split(/("(?:[^"\\]|\\.)*")/).map((part, index) => (index % 2 === 1 ? part : part.toLowerCase().replace(/[*_`"'\u2018\u2019\u201c\u201d>]/g, '').replace(/\s+/g, ' '))).join('').trim();

/** Whether the plugin's exact question was put to the user (as a message or with the question tool) after the yes a call stands on (`anchor`), or that yes cannot be placed: then only the exact reading may decide what the user answered, not an earlier yes read another way. */
export async function answeredExactAfter(paseo: PaseoApi, agentId: string, question: string, anchor: string | undefined): Promise<boolean> {
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 400 });
  const entries = answeredQuestions([...(page.entries as unknown as Entry[])].sort((a, b) => (a.seqStart ?? 0) - (b.seqStart ?? 0))).sort((a, b) => (a.seqStart ?? 0) - (b.seqStart ?? 0));
  const asked = plain(question);
  const puts = entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.item.type === 'assistant_message' && plain(entry.item.text ?? '') === asked);
  if (puts.length === 0) return false;
  const at = anchor === undefined ? -1 : entries.findIndex(entry => anchorOf(entry) === anchor);
  return puts.some(({ index }) => index > at) || at < 0;
}

/**
 * Whether the user said yes to this team: the last thing the user wrote to the orchestrator is a yes, and before it the
 * orchestrator wrote something that names the team (one of `names`). Stateless, so a retry after the user's yes just passes.
 * For an adopted session (`boundary`), only what was written after it was adopted counts: its imported history is ignored, so an
 * old mention of a template and an old "yes" can never approve a team.
 */
export async function confirmedByUser(paseo: PaseoApi, agentId: string, names: readonly string[], boundary?: AdoptionBoundary, implied?: ImpliedApproval, spent?: string, wording: ConfirmWording = { tool: APPROVE_TOOL }): Promise<Confirmation> {
  if (boundary && boundary.seq === undefined) {
    return { ok: false, reason: `This team has no record of where the adopted session's earlier conversation ends, so nothing in it can count as the user's yes. Run \`ateam team attach\` to record it, then put the proposal to the user again.` };
  }
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 400 });
  // A click counts only where the plugin asked the exact question itself (a permission, or the question for exactly an amend_team call's changes): any other reader (a name in an earlier message, a reply read against the changes it covers) cannot tell what a Yes was to, so it keeps to typed replies.
  const clicks = wording.clicks === true && wording.question !== undefined;
  const sorted = [...(page.entries as unknown as Entry[])].sort((a, b) => (a.seqStart ?? 0) - (b.seqStart ?? 0));
  const all = (clicks ? answeredQuestions(sorted) : sorted).sort((a, b) => (a.seqStart ?? 0) - (b.seqStart ?? 0));
  // `spent`: a message that already approved something. It and what came before it cannot approve again, nor can a proposal made before it.
  let spentAt = spent ? all.findIndex(entry => anchorOf(entry) === spent) : -1;
  // A yes that was a click is not an entry of a typed-only reader, but it still marks where earlier yeses were spent: whatever came before it stays behind.
  if (spent && spentAt < 0 && /^question:.+:\d+$/.test(spent)) {
    const click = answeredQuestions(sorted).find(entry => anchorOf(entry) === spent);
    if (click) spentAt = all.reduce((last, entry, index) => ((entry.seqStart ?? 0) <= (click.seqStart ?? 0) ? index : last), -1);
  }
  let entries = all.filter((entry, index) => afterAdoption(entry, boundary) && index > spentAt);
  // What the user typed: a message that is a harness or plugin block is no one's reply, and a block inside one is cut out.
  const spoken = (entry: Entry, type: string) => (entry.item.type === type && typeof entry.item.text === 'string' ? (type === 'user_message' ? userText(entry.item.text) : entry.item.text) : undefined);

  let reply = -1;
  entries.forEach((entry, index) => {
    const text = spoken(entry, 'user_message');
    if (text !== undefined) reply = index;
  });
  const wanted = names.map(name => name.toLowerCase()).filter(Boolean);
  const asked = wording.question !== undefined ? plain(wording.question) : undefined;
  // What the user wrote that can take the yes back: their typed messages and their answers to this same question, not their clicks on other questions.
  const withdrawing = (entry: Entry): string | undefined => {
    const text = spoken(entry, 'user_message');
    const click = /^(question:.+):\d+$/.exec(entry.item.messageId ?? '');
    if (text === undefined || (click && !entries.some(other => other.item.messageId === `${entry.item.messageId}:asked` && plain(other.item.text ?? '') === asked))) return undefined;
    return text;
  };
  // A yes the user took back and the question put again: the answer to the new question stands apart from what came before it (the old yes stays withdrawn).
  if (asked !== undefined && wording.withdrawn) {
    let cut = -1;
    entries.forEach((entry, index) => {
      const text = withdrawing(entry);
      if (text !== undefined && wording.withdrawn!([text]) && entries.slice(index + 1).some(later => { const said = spoken(later, 'assistant_message'); return said !== undefined && plain(said) === asked; })) cut = index;
    });
    if (cut >= 0) entries = entries.slice(cut + 1);
  }
  if (asked !== undefined) {
    // The structured question: the latest message that holds it in full, and the first real reply after that message is the answer.
    let at = -1;
    entries.forEach((entry, index) => {
      const text = spoken(entry, 'assistant_message');
      // With `reads` the first message that holds it: the question put again (same ref) does not move the start past an answer already given.
      if (text !== undefined && plain(text) === asked && (!wording.reads || at < 0)) at = index;
    });
    reply = -1;
    if (at >= 0) {
      // Whose question is open: a question about another ref in between takes the user's replies until this one is put again.
      let away = false;
      for (let index = at + 1; index < entries.length; index++) {
        if (wording.reads) {
          // Any later reply while the requests wait: the first that reads as a yes or a no answers; a remark in between does not, and neither does anything the
          // orchestrator said or asked in between: the question stays open until the user answers it, and the user's clear yes is that answer.
          const orchestratorSaid = spoken(entries[index]!, 'assistant_message');
          if (orchestratorSaid !== undefined) {
            if (plain(orchestratorSaid) === asked) away = false;
            // Another question put to the user through the question tool (its click is read as a reply): its answer is not this one's.
            else if (wording.closed || /^question:.+:asked$/.test(entries[index]!.item.messageId ?? '') || [...orchestratorSaid.matchAll(/\(ref ([0-9a-f]+)\)/g)].some(m => !wanted.includes(m[1]!.toLowerCase()))) away = true;
            continue;
          }
          const text = spoken(entries[index]!, 'user_message');
          if (text === undefined || away) continue;
          if (wording.reads(text) === 'other') { if (reply < 0) reply = index; continue; }
          reply = index;
          break;
        }
        // Another message of the orchestrator's between the question and the reply: the reply answers that one, not the question.
        if (spoken(entries[index]!, 'assistant_message') !== undefined) break;
        const text = spoken(entries[index]!, 'user_message');
        if (text !== undefined) { reply = index; break; }
      }
    }
  }
  const said = entries.slice(0, Math.max(reply, 0)).filter(entry => spoken(entry, 'assistant_message') !== undefined);
  const proposed = asked !== undefined ? reply >= 0 : wording.covers
    // A short yes answers the message the orchestrator wrote last before it, not an earlier one.
    ? reply >= 0 && (said.length > 0 || wording.alone?.(spoken(entries[reply], 'user_message')!) === true) && wording.covers(said.length > 0 ? [spoken(said[said.length - 1]!, 'assistant_message')!] : [], spoken(entries[reply], 'user_message')!)
    : said.some(entry => {
      const text = spoken(entry, 'assistant_message')?.toLowerCase();
      return text !== undefined && wanted.some(name => text.includes(name));
    });

  const yes = wording.yes ?? (asked !== undefined ? isClearYes : isYes);
  // A yes that another agent sent (`paseo send` from an agent's shell) is a tool call in the timeline, never a user message: it does not count, and the refusal says so.
  const fromAgent = agentYes(entries, reply, yes);
  const agentNote = fromAgent ? ` A message that says yes came from ${fromAgent}, not from the user, so it does not count: only the user's own message does. Ask the user to reply directly in this conversation.` : '';
  const unproposed = reply < 0 || !proposed;
  const impliedByRequest = implied && (unproposed || !yes(spoken(entries[reply], 'user_message')!)) ? approvedByRequest(all, entries, boundary, implied) : undefined;
  if (impliedByRequest?.ok) return { ...impliedByRequest, byRequest: true };
  const why = (impliedByRequest?.reason ? ` ${impliedByRequest.reason} If the request is unclear, ask the one thing that is.` : '') + agentNote;

  if (wording.earlier && asked === undefined && wording.covers && reply >= 0 && (unproposed || !yes(spoken(entries[reply], 'user_message')!))) {
    const found = earlierYes(entries, reply, spoken, wording, yes);
    if (found) return found;
  }

  if (unproposed && fromAgent) {
    return { ok: false, reason: `The user has not answered yet: a message that says yes came from ${fromAgent}, not from the user, so it does not count; only the user's own message does. Ask the user to reply directly in this conversation (put the proposal to them first if you have not), then end your turn. Call ${wording.tool} again after they answer.${impliedByRequest?.reason ? ` ${impliedByRequest.reason}` : ''}` };
  }
  if (unproposed) {
    return { ok: false, reason: `The user has not been asked yet. ${wording.ask ?? `Tell the user in the conversation who is on ${names[0] ?? 'the team'} and what you would change, ask whether to go ahead, then end your turn.`} Call ${wording.tool} again after they answer.${why}` };
  }
  const text = spoken(entries[reply], 'user_message')!;
  if (!yes(text)) {
    return { ok: false, reason: `The user's last message is not a yes: "${truncate(text, 160)}". Answer what they said, change the proposal if they asked, and ask again; call ${wording.tool} only after a clear yes.${why}` };
  }
  if (asked !== undefined && wording.withdrawn) {
    const later = entries.slice(reply + 1).map(withdrawing).filter((value): value is string => value !== undefined);
    if (wording.withdrawn(later)) return { ok: false, reason: `The user wrote after their yes: "${truncate(later.join(' / '), 160)}", which takes it back. Ask again, with the question, and call ${wording.tool} only after a new clear yes.` };
  }
  return { ok: true, reply: text, anchor: anchorOf(entries[reply]) };
}
