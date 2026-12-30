// The tools the plugin gives the orchestrator.
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { ORCHESTRATOR_LABEL, truncate } from '../shared';
import type { PaseoApi } from '@getpaseo/client';
import type { Team } from '../model';
import { buildCharter, markCharterMember } from '../teams';
import { amendCharter, type Change, OPS } from '../teams/amend';
import { basename } from 'node:path';
import { loadTemplate, templateNames } from '../teams/templates';
import { fallbacksOf, listId, membersRefusal, NO_LIST, type AllowedModels } from '../models';
import { baseProvider } from './providers';
import { confirmedByUser, isYes, mentioned, plain, answeredExactAfter, replyKind } from './confirm';
import { amendQuestion } from './amendQuestion';
import { type Explicit, explicitAmendment, explicitRequest, followUpsAnswered, type FollowUpRecord, namesFollowUp, offerCovers, roleWord, takenOut } from './explicit';
import { readTeamMeta } from './meta';
import { failed, Identity, orchestratorCaller } from './identity';
import { AMEND_TOOL, APPROVE_TOOL } from './prompt';
import type { ReplaceOrigin } from './health';
import type { TeamStore } from './store';

/**
 * The user's yes to a template, recorded: the template becomes the team's charter (every member `planned`, members
 * already on the team `active`), and TEAM.md is rewritten. Only the orchestrator may call it, once per team.
 */
export function approveTeamTool(store: TeamStore, templatesDir: () => Promise<string>, now: () => Date = () => new Date(), identity: Identity = new Identity({ store }), impliedApproval: () => Promise<boolean> = async () => true, allowedModels: () => AllowedModels = () => NO_LIST) {
  return defineAgentTool({
    name: APPROVE_TOOL,
    title: 'Approve the team',
    description: 'Record the team the user approved: a template name from the templates folder, or the path of your adapted copy of one. If the user\'s own message already asks for exactly this team (names the template, or the roles, how many of each and the models), call it at once: the plugin reads that message and approves it. Otherwise put the proposal to the user in the conversation first (name the template in it), end your turn, and call this after their yes. It refuses when neither happened, and says why.',
    input: z.object({ template: z.string().min(1).describe('A template name (feature-team), or the path of a draft file') }),
    execute: async ({ template }, { agent, paseo }) => {
      const caller = await orchestratorCaller(identity, APPROVE_TOOL, { agent, paseo });
      if (failed(caller)) return caller;
      const { team } = caller;
      const id = team.id;
      if (team.charter) return { isError: true, text: `Team ${team.name} already has the charter "${team.charter.template}". To change it (add, remove or replace a member, or change a model) call amend_team.` };
      let byRequest: { anchor: string; reply: string } | undefined;
      let approvedBy: string | undefined;
      try {
        const loaded = loadTemplate(template, await templatesDir());
        const refused = membersRefusal(loaded.template.members, allowedModels());
        if (refused) return { isError: true, text: `Not approved: ${refused}` };
        // Only a spawned orchestrator can be unattended; an adopted one is the user's own session, and the user is always there.
        if (!(team.orchestrator === undefined && readTeamMeta(agent.metadata)?.unattended)) {
          const names = [...new Set([loaded.template.name, basename(template).replace(/\.md$/i, ''), template])];
          const { orchestrator } = team;
          const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
          const dir = await templatesDir();
          const spec = { template: loaded.template, templateNames: templateNames(dir), byName: names.includes(template) && !/[\\/]/.test(template) && !/^[~.]/.test(template) };
          const implied = (await impliedApproval()) ? { check: (text: string) => explicitRequest(text, spec) } : undefined;
          const confirmation = await confirmedByUser(paseo, agent.id, names, boundary, implied);
          if (!confirmation.ok) return { isError: true, text: `Not approved: ${confirmation.reason}` };
          approvedBy = confirmation.anchor;
          if (confirmation.byRequest) byRequest = { anchor: confirmation.anchor, reply: confirmation.reply };
        }
        const charter = buildCharter(loaded.template, loaded.base, now().toISOString());
        if (approvedBy) charter.approvedBy = approvedBy;
        if (byRequest) charter.changes = [...(charter.changes ?? []), `approved on the user's own request (message ${byRequest.anchor}): "${truncate(byRequest.reply.replace(/\s+/g, ' '), 120)}"`];
        // The yes was checked after an await: a second call that got here first has already approved a charter, and one yes approves one.
        let already: string | undefined;
        store.update(id, current => {
          if (current.charter) {
            already = current.charter.template;
            return;
          }
          current.charter = charter;
          for (const member of current.members) {
            if (member.label !== ORCHESTRATOR_LABEL) markCharterMember(charter, member.label, 'active', undefined, member);
          }
        });
        if (already) return { isError: true, text: `Team ${team.name} already has the charter "${already}".` };
        const members = charter.members.map(member => `${member.label} (${member.state})`).join(', ');
        return { text: `Charter "${charter.template}" approved${byRequest ? ' on the user\'s own request' : ''} with ${charter.members.length} members: ${members}. TEAM.md: ${store.teamFilePath(id)}.${byRequest ? ' Launch the members now, then tell the user the team in one short table (member, role, model).' : ''}` };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}

interface AmendDeps {
  /** Replaces a running member's agent with a new one with the charter's settings (Health.replaceNow). */
  replace: (paseo: PaseoApi, team: Team, label: string, why: string, origin: ReplaceOrigin, modelChanged: boolean) => Promise<{ agentId: string; message: string }>;
  /** Why a member's agent is dead or silent, from the plugin's own look at it (Health.inspect); nothing when it is healthy or unknown. */
  verify?: (paseo: PaseoApi, team: Team, label: string) => Promise<string | undefined>;
  impliedApproval?: () => Promise<boolean>;
  /** The user's allowed-models list. Default: none, so every model is allowed. */
  allowedModels?: () => AllowedModels;
  /** The provider string the member runs on, when the plugin itself has found that model gone from its provider's catalog (two lists 30 s apart); nothing otherwise. Default: nothing, so no fallback applies. */
  modelGone?: (paseo: PaseoApi, team: Team, label: string, instead?: string) => Promise<string | undefined>;
  /** The follow-ups the orchestrator recorded for the team, open and recently closed: a reply that names one by its id ("F560 is done") answers what it says. Default: none. */
  followUps?: (teamId: string) => FollowUpRecord[];
}

/** The members already added on the strength of one message, counted by role. */
function addsByRole(ops: readonly string[] | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const label of (ops ?? []).filter(op => op.startsWith('add:')).map(op => op.slice(4))) counts.set(roleWord(label), (counts.get(roleWord(label)) ?? 0) + 1);
  return counts;
}

// A question that puts the change on this member the other way round ("shall I keep old-compact instead?", "should old-compact remain?"): the user's answer to it is newer than an earlier yes. The member is the object or the subject of the reversal, so "keep the logs old-compact wrote" is not one.
const reverses = (said: string, id: string): boolean => {
  const member = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const object = `(?:keep|retain|preserve|leave|restore|cancel|skip|undo|reconsider|(?:do not|don'?t|not)\\s+(?:remove|replace|delete))\\s+(?:(?:the|of|that|this|retired|old|member)\\s+)*`;
  const subject = `\\s+(?:(?:should|shall|will|can|could)\\s+)?(?:stay|stays|remain|remains|be\\s+(?:kept|left|retained|preserved)|in\\s+place|still\\s+need(?:ed|s)?)\\b`;
  return new RegExp(`\\b${object}(?<![\\w-])${member}(?![\\w-])|(?<![\\w-])${member}(?![\\w-])${subject}`, 'i').test(said);
};
const OP_WORDS: Record<string, string> = { add: 'add|adding|added', remove: 'remove|removed|removing|removal|drop|dropping|delete|deleting|retire|retiring', replace: 'replace|replaced|replacing|replacement|swap|swapping', change: 'change|changing|edit|editing' };
// A question that names this member and the op asked of it, close together in any wording ("shall I go ahead and remove old-compact?", "do you still want old-compact removed?"): its answer is newer than an earlier yes. Only filler words may stand between them, and the member is the whole target, not a possessive or the start of another object ("remove old-compact's logs", "remove the old-compact logs"), so "remove coder from the pass and check old-compact" and "remove the logs old-compact wrote" are other subjects.
const namesOp = (said: string, change: { op: string; id: string }): boolean => {
  const member = `(?<![\\w-])${change.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`;
  const op = `\\b(?:${OP_WORDS[change.op] ?? change.op})\\b`;
  const between = `(?:[ ]+(?:the|of|that|this|should|shall|will|can|could|must|retired|old|member|agent|now|it|to|be|been|being|still|also|please|really|go|ahead|and)){0,3}[ ]+`;
  const target = `${member}(?!['\u2019]s?\\b)(?![ ]+(?!(?:member|agent|now|from|too|and|or|please|today|then|as|before|after|for|so|if|when|because|since|to|with|on|in|at|but|while|until)\\b)\\w)`;
  return new RegExp(`${op}${between}${target}|${member}${between}${op}`, 'i').test(said.replace(/[`*"\u201c\u201d]/g, ''));
};

/** The plugin's own question for a call's changes (it ends with its ref): a reply to it is read against that exact text only, never by the free-text matcher. */
const ASKED = /team question for [^]*\(ref [0-9a-f]{8}\)/i;

/** A message that stops or revises what was agreed to: said after a yes, it takes the yes back (so does any later message that names a member of the change). */
const WITHDRAWS = /\b(?:instead|rather|actually|change|switch|replace|swap|use|cancel(?:l?ed|l?ing)?|stop|don'?t|do not|never ?mind|forget it|wait|hold (?:on|off)|undo|revert|scrap|abort)\b|\bno\b/i;

/** A change with `provider`, taken from `agent` (its old name) when only that is given. */
const withProvider = ({ agent, ...change }: z.infer<typeof changeSchema>): Omit<z.infer<typeof changeSchema>, 'agent'> =>
  change.provider === undefined && agent !== undefined ? { ...change, provider: agent } : change;

const changeSchema = z.object({
  op: z.enum(OPS).describe('add: a new member (planned; start it with launch_member). remove: drop a member that has no agent (retire it first). change: edit a member that has not started (its model, provider, worktree) or any member\'s role, checks, talks-to, start, retire, context. replace: swap a member that has an agent for a new agent with a new model or provider; its worktree and open tasks move over.'),
  id: z.string().min(1).describe('The member id (reviewer-opus); for add, a new one that does not end in -<number>'),
  role: z.string().optional().describe('One line (required for add)'),
  kind: z.string().optional().describe('developer, research, reviewer, communicator or watcher (default: guessed from the id)'),
  model: z.string().optional().describe('The model id; an empty string is the default worker model'),
  provider: z.string().optional().describe('claude, opencode or codex (default: kept, or opencode for a model Claude cannot run)'),
  agent: z.string().optional().describe('The old name of provider'),
  worktree: z.boolean().optional(),
  repo: z.string().optional(),
  checks: z.array(z.string()).optional().describe('Member ids it reviews'),
  talksTo: z.array(z.string()).optional().describe('Member ids it may task_send directly'),
  start: z.enum(['now', 'on-demand']).optional(),
  retire: z.enum(['auto', 'keep', 'close']).optional().describe('auto: retires on its own when done; keep: stays on call (close is the old name of auto)'),
  context: z.string().optional().describe('Text placed at the top of its brief'),
});

/**
 * The amendments that need no yes from the user: bringing back a member that is down, with another model or provider and nothing
 * else (role, kind, checks, talks-to, lifecycle, workspace, context stay as approved). Each change must be proven by the plugin
 * itself, never by the caller's `why`: a member with an agent whose agent the plugin finds dead or silent (`replace`), or a
 * planned member whose launch failed to start with the model it has (`change`, to a different model or provider). Retired or healthy
 * members, adds and removes are not covered. Returns the proofs, or nothing when any change is not covered.
 */
/** A member that is on the roster, or an earlier agent of it ran (retired, or a failed replacement kept its model). */
const hasRun = (team: Team, label: string): boolean => {
  const member = team.charter?.members.find(m => m.label === label);
  return team.members.some(m => m.label === label) || !!member?.kept || !!member?.resume || member?.state === 'retired' || member?.state === 'active';
};

/**
 * A member that has run, moved without a yes from the user because the user declared the move: its model is gone from the catalog (the plugin looked, twice),
 * and the new model is a `fallback` of its entry on the user's allowed-models list, is on that list itself, and is offered now. Only the model changes, on an
 * opencode member; every other case (no fallback declared, a model off the list, a model that is still offered or that nobody looked at) is the user's call.
 */
async function fallbackProof(paseo: PaseoApi, team: Team, change: Change, deps: AmendDeps, recheck: Array<() => string | undefined>): Promise<string | undefined> {
  if (change.op !== 'replace' || change.provider !== undefined || !change.model?.trim() || !deps.modelGone) return undefined;
  // Only a member on this machine: another host has its own catalog, which this daemon does not read.
  const entry = team.members.find(m => m.label === change.id);
  if (!entry || entry.host || entry.serverId !== team.serverId) return undefined;
  const running = await deps.modelGone(paseo, team, change.id);
  if (!running || baseProvider(running) !== 'opencode' || !running.includes('/')) return undefined;
  const old = running.slice(running.indexOf('/') + 1);
  const wanted = listId(change.model, 'opencode');
  const declared = () => fallbacksOf(old, deps.allowedModels?.() ?? NO_LIST, 'opencode').includes(wanted);
  if (!declared()) return undefined;
  // The model that is gone and the one it moves to are judged against one list, read just now.
  if ((await deps.modelGone(paseo, team, change.id, `opencode/${wanted}`)) !== running) return undefined;
  // The user's list is read again when the move is applied: a fallback they took away meanwhile is not a move.
  recheck.push(() => (declared() ? undefined : `${wanted} is no longer a declared fallback of ${old}`));
  return `${change.id}: ${old} is gone from its provider's catalog; ${wanted} is the user's declared fallback and is offered`;
}

async function recoveryProof(paseo: PaseoApi, team: Team, changes: readonly Change[], deps: AmendDeps, recheck: Array<() => string | undefined>): Promise<string[] | undefined> {
  if (!team.charter) return undefined;
  const proofs: string[] = [];
  for (const change of changes) {
    if (change.op !== 'replace' && change.op !== 'change') return undefined;
    const settings = Object.entries(change).filter(([key, value]) => value !== undefined && key !== 'op' && key !== 'id');
    if (settings.length === 0 || settings.some(([key]) => key !== 'model' && key !== 'provider')) return undefined;
    const member = team.charter.members.find(m => m.label === change.id);
    if (!member) return undefined;
    // A member that has been launched (it is on the roster, or an earlier agent of it ran) keeps its model until the user says otherwise: a dead agent
    // or a failed replacement of it is no reason to move it. Only a member whose model never started can be moved without the user's yes.
    if (team.members.some(m => m.label === change.id) || member.kept) {
      // One member at a time: a call that moves several, or moves one with other changes, is the user's.
      const moved = changes.length === 1 && team.members.some(m => m.label === change.id) && !settings.some(([key]) => key !== 'model') ? await fallbackProof(paseo, team, change, deps, recheck) : undefined;
      if (!moved) return undefined;
      proofs.push(moved);
      continue;
    }
    {
      const failure = member.startFailure;
      if (change.op !== 'change' || member.state !== 'planned' || !failure) return undefined;
      const model = change.model !== undefined ? change.model.trim() || undefined : member.model;
      if (model === failure.model && (change.provider ?? member.provider) === failure.provider) return undefined;
      proofs.push(`${change.id} did not start: ${truncate(failure.reason, 80)}`);
    }
  }
  return proofs;
}

/**
 * The user's yes to a change of the approved team, recorded: members added, removed, changed, or replaced with a new agent. One yes,
 * one message: the user's own explicit request for exactly these changes (`explicitAmendment`) or their yes to the orchestrator's
 * proposal of them, either one after the message that last approved the team or an amendment (`charter.approvedBy`). The team's approval
 * mode, outside posting and destinations are not part of it. Only a recovery the plugin has verified (`recoveryProof`) needs no yes.
 * Only the orchestrator may call it.
 */
export function amendTeamTool(store: TeamStore, deps: AmendDeps, identity: Identity = new Identity({ store })) {
  return defineAgentTool({
    name: AMEND_TOOL,
    title: 'Amend the team',
    description: 'Change the approved team: add a member (a communicator, another reviewer), remove one, change one that has not started, or replace one that has an agent with a new agent on a different model (a dead or silent member, or the user wants another model). Existing members, their tasks and worktrees are kept. All the changes of one request go in ONE call. A member that never started needs no yes: change the model of a member whose launch failed to start, with only a new model or provider; the plugin checks that and refuses otherwise. A member that has run keeps its model through every automatic replacement (dead, silent or retired); moving it to another model is the user\'s call, never the plugin\'s or yours. Everything else (adding or removing a member, replacing a healthy or retired one, changing a role, its checks, who it talks to, its worktree or lifecycle) needs the user: if their own latest message already asks for exactly these changes (names the member or role and each model), call it at once and the plugin reads that message and approves it; otherwise put the change to the user in the conversation (name the members), end your turn, and call this after their yes. It refuses when neither happened, and says why. Then launch_member each added member and give it work.',
    input: z.object({
      changes: z.array(changeSchema).min(1).describe('The changes, in order'),
      why: z.string().optional().describe('Why, in a few words: recorded with the change'),
    }),
    execute: async ({ changes: given, why }, { agent, paseo }) => {
      const changes = given.map(withProvider);
      const caller = await orchestratorCaller(identity, AMEND_TOOL, { agent, paseo });
      if (failed(caller)) return caller;
      const { team } = caller;
      const id = team.id;
      if (!team.charter) return { isError: true, text: `Team ${team.name} has no approved charter yet: call approve_team.` };
      const rosterOf = (current: Team) => new Set(current.members.map(m => m.label));
      try {
        // A dry run on a copy: nothing is asked of the user, or changed, for a change that cannot be made.
        const dryRun = structuredClone(team.charter);
        amendCharter(dryRun, rosterOf(team), changes as Change[]);
        // Only a new member or a model the caller names is checked: a member that already exists keeps its model through replace, resume and self-heal, until the user changes it.
        const starting = new Set((changes as Change[]).filter(c => c.op === 'add' || c.model !== undefined || c.provider !== undefined).map(c => c.id));
        const refused = membersRefusal(dryRun.members.filter(m => starting.has(m.label)), deps.allowedModels?.() ?? NO_LIST);
        if (refused) return { isError: true, text: `Not amended: ${refused}` };
        const known = new Map(team.charter.members.map(m => [m.label, m.kind] as [string, string | undefined]));
        const unattended = team.orchestrator === undefined && readTeamMeta(agent.metadata)?.unattended;
        // Nobody is there to say yes: a member that has run is not moved to another model either.
        const moved = unattended ? (changes as Change[]).find(c => (c.model !== undefined || c.provider !== undefined) && hasRun(team, c.id)) : undefined;
        if (moved) return { isError: true, text: `Not amended: ${moved.id} has run, so only the user can move it to another model, and this team has no user to ask.` };
        let anchor: string | undefined;
        let byRequest: { reply: string } | undefined;
        let reused = false;
        const checkedOps = JSON.stringify(team.charter.approvedOps ?? null);
        const checkedBy = team.charter.approvedBy;
        const keys = (changes as Change[]).map(change => `${change.op}:${change.id}`);
        const recheck: Array<() => string | undefined> = [];
        const recovery = unattended ? undefined : await recoveryProof(paseo, team, changes as Change[], deps, recheck);
        const operational = recovery !== undefined;
        // A move of a member that has an agent, made without the user's yes, is bound to the member and model the proof looked at: if either changes before it is applied, it is not applied.
        const looked = operational ? team.members.find(m => m.label === (changes as Change[])[0]!.id) : undefined;
        const lookedAt = looked && team.charter.members.find(m => m.label === looked.label);
        const pinned = looked && lookedAt ? JSON.stringify([looked.agentId, lookedAt.model, lookedAt.provider, lookedAt.state]) : undefined;
        if (!unattended && !operational) {
          const { orchestrator } = team;
          const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
          const onTeam = new Set(team.members.map(m => m.label));
          const recorded = deps.followUps?.(id) ?? [];
          const answered = (reply: string) => followUpsAnswered(reply, recorded);
          const attempt = async (reuse: boolean) => {
            const priorAdds = reuse ? addsByRole(team.charter!.approvedOps) : undefined;
            const context = { idle: new Set(team.charter!.members.map(m => m.label).filter(label => !onTeam.has(label))), ran: new Set(team.charter!.members.map(m => m.label).filter(label => hasRun(team, label))), priorAdds };
            const implied = (deps.impliedApproval ? await deps.impliedApproval() : true) ? { check: (text: string): Explicit => (namesFollowUp(text) ? { ok: false, reason: 'the message names a follow-up, and a follow-up is answered only by its own text' } : explicitAmendment(text, changes as Change[], known, context)), lastOnly: true } : undefined;
            // A yes to an offer covers each change on its own: members added by role, but a removal or a replacement only when it was named or the user asked for it.
            // A reply that names a follow-up the orchestrator recorded ("F560 is done") is a yes to what that follow-up says and nothing else; one that names a follow-up and answers none is no yes.
            const covers = (said: string[], reply: string) => { if (said.some(text => ASKED.test(plain(text)))) return false; const mine = answered(reply); return mine.length ? offerCovers(changes as Change[], mine.map(record => record.text), '', known, { ...context, recorded: true }) : offerCovers(changes as Change[], said, reply, known, context); };
            // An earlier yes of the user's stands until a later message of theirs takes the member out ("keep coder-2") or names the follow-up that records the change without answering it ("F560 isn't done").
            // Only the first attempt looks back: the one-yes reuse across the cap is for the user's latest message.
            const namedCovering = (text: string) => [...text.matchAll(/(?<![\w-])f(\d+)(?![\w-])/gi)].some(match => { const record = recorded.find(item => item.id.toUpperCase() === `F${match[1]}`); return record !== undefined && (changes as Change[]).some(change => offerCovers([change], [record.text], '', known, { ...context, recorded: true })); });
            const withdrawn = (later: string[]) => later.some(text => (namesFollowUp(text) && answered(text).length === 0 && namedCovering(text)) || (changes as Change[]).some(change => takenOut(text, change.id, known.get(change.id))));
            const reasked = (said: string) => (changes as Change[]).some(change => reverses(said, change.id) || namesOp(said, change)) || namedCovering(said);
            const wording = { tool: APPROVE_TOOL, covers, alone: (reply: string) => answered(reply).length > 0, ...(reuse ? {} : { earlier: { withdrawn, reasked } }), yes: (text: string) => (namesFollowUp(text) ? answered(text).length > 0 : isYes(text)) };
            return confirmedByUser(paseo, agent.id, changes.map(change => change.id), boundary, implied, reuse ? undefined : team.charter!.approvedBy, wording);
          };
          const asked = amendQuestion(team, changes as Change[]);
          // The user's reply to the plugin's own question for exactly these changes (a click on it, or a typed yes) is a yes to them and nothing else. The tool's
          // definition is frozen for a running opencode server, so there is no input for it: the question is a function of the changes, and a refusal returns it.
          const exact = () => confirmedByUser(paseo, agent.id, [asked.ref], boundary, undefined, team.charter!.approvedBy, {
            tool: AMEND_TOOL,
            question: asked.question,
            clicks: true,
            closed: true,
            reads: replyKind,
            // Anything the user writes after the yes that says no, stop or cancel, or takes a member of the change out, takes it back (the call is refused, not read around it).
            withdrawn: later => later.some(text => replyKind(text) === 'no' || WITHDRAWS.test(text) || mentioned(text, (changes as Change[]).map(change => change.id)).length > 0 || (changes as Change[]).some(change => takenOut(text, change.id, known.get(change.id)))),
            ask: `Put the question from ${AMEND_TOOL} to the user word for word, the ref included, as a message of its own with nothing added before or after it; then end your turn.`,
          });
          let confirmation = await attempt(false);
          let clickedExact = false;
          if (!confirmation.ok) {
            const reason = confirmation.reason;
            const clicked = await exact();
            clickedExact = clicked.ok;
            confirmation = clicked.ok ? clicked : { ok: false, reason: `${reason} To ask the user: put this question to them word for word, as a message of its own (or with the \`question\` tool, options Yes and No), end your turn, and when they say yes call amend_team again with exactly these changes: ${asked.question}` };
          }
          // The yes that approved the last amendment (not the one that approved the team) may carry the rest of the same proposal (the cap on one amendment splits a big change in two calls): it is still the user's latest message, and what it covers is checked again.
          if (!confirmation.ok && team.charter.approvedBy && team.charter.approvedOps) {
            const again = await attempt(true);
            if (again.ok && again.anchor === team.charter.approvedBy) { confirmation = again; reused = true; }
          }
          // The user's click on the plugin's own question for exactly these changes, later than the yes the other reading stood on, is their latest word on them: the exact reading decides (a No, a later cancel or a fresh yes), not the earlier yes.
          if (confirmation.ok && !clickedExact && await answeredExactAfter(paseo, agent.id, asked.question, confirmation.anchor)) {
            const decided = await exact();
            confirmation = decided.ok ? decided : { ok: false, reason: decided.reason };
          }
          if (!confirmation.ok) return { isError: true, text: `Not amended: ${confirmation.reason}` };
          anchor = confirmation.anchor;
          if (confirmation.byRequest) byRequest = { reply: confirmation.reply };
        }

        let result: ReturnType<typeof amendCharter> | undefined;
        let stale: string | undefined;
        store.update(id, current => {
          if (!current.charter) return;
          const withdrawn = recheck.map(check => check()).find(reason => reason !== undefined);
          if (withdrawn) { stale = `${withdrawn}: call amend_team again.`; return; }
          // The yes was checked after an await: apply the changes to the charter as it is now, or not at all.
          if (pinned) {
            const now = current.members.find(m => m.label === looked!.label);
            const entry = current.charter.members.find(m => m.label === looked!.label);
            if (!now || !entry || JSON.stringify([now.agentId, entry.model, entry.provider, entry.state]) !== pinned) { stale = `${looked!.label} changed while the catalog was checked: call amend_team again.`; return; }
          }
          if (anchor && !reused && current.charter.approvedBy === anchor) { stale = 'That message already approved a change.'; return; }
          // The receipt is what was checked, or another amendment has been approved meanwhile and this one is called again.
          if (anchor && (current.charter.approvedBy !== checkedBy || JSON.stringify(current.charter.approvedOps ?? null) !== checkedOps)) { stale = 'The approval changed while this was checked: call amend_team again.'; return; }
          if (reused && keys.some(key => current.charter!.approvedOps?.includes(key))) { stale = 'That message already approved this change.'; return; }
          const copy = structuredClone(current.charter);
          try {
            result = amendCharter(copy, rosterOf(current), changes as Change[]);
          } catch (error) {
            stale = (error as Error).message;
            return;
          }
          const record = `${result.summary.join('; ')}${byRequest ? ` on the user's own request (message ${anchor}): "${truncate(byRequest.reply.replace(/\s+/g, ' '), 120)}"` : anchor ? ` with the user's yes (message ${anchor})` : recovery ? ` by the orchestrator, recovery verified by the plugin (${recovery.join('; ')})` : ''}${why ? ` (${truncate(why, 80)})` : ''}`;
          for (const change of changes as Change[]) {
            const member = copy.members.find(m => m.label === change.id);
            if (member && (change.model !== undefined || change.provider !== undefined)) delete member.startFailure;
          }
          copy.changes = [...(copy.changes ?? []), record];
          if (anchor) {
            copy.approvedOps = [...(reused ? current.charter.approvedOps ?? [] : []), ...keys];
            copy.approvedBy = anchor;
          }
          current.charter = copy;
        });
        if (stale || !result) return { isError: true, text: stale ?? `Team ${team.name} has no charter.` };

        const lines: string[] = [`Charter amended: ${result.summary.join('; ')}. TEAM.md: ${store.teamFilePath(id)}.`, ...result.notes];
        const swapped: string[] = [];
        for (const label of result.replace) {
          try {
            const outcome = await deps.replace(paseo, store.get(id)!, label, recovery ? `replaced by the orchestrator, recovery verified by the plugin (${why ?? recovery.join('; ')})` : `swapped at the user's request (${why ?? 'amend_team'})`, recovery ? 'recovery' : 'user', (changes as Change[]).some(c => c.id === label && (c.model !== undefined || c.provider !== undefined)));
            swapped.push(outcome.message);
          } catch (error) {
            swapped.push(`${label} could not be replaced: ${(error as Error).message}`);
          }
        }
        lines.push(...swapped);
        if (result.added.length) lines.push(`Launch ${result.added.join(', ')} now with launch_member, give each its work, and tell the user the change in one line.`);
        else if (result.changed.length && !result.replace.length) lines.push('Nothing was restarted: a change to a member that is running applies to its next agent (replace swaps it now).');
        return { text: lines.join(' ') };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
