// A member's permission request, answered from the team's own orchestrator: the user reads what it asks in the orchestrator's
// conversation, says yes or no there, and `team_permission` carries it to the waiting member, so nobody opens the member's pane or Paseo.
// The plugin never decides: an allow is accepted only after the user said yes to the orchestrator in their own words (the same check
// `approve_team` has, confirm.ts), once per message; a deny needs nothing, since it only keeps the member waiting no longer than the
// user wanted. A request answered elsewhere (Paseo, the member's pane) is no longer pending, and the tool says so.
import type { PaseoApi } from '@getpaseo/client';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { orchestratorMember, readStoredApproval, type PermissionAsk, type PermissionBatchItem, type Team } from '../model';
import { confirmedByUser, mentioned, replyKind } from './confirm';
import { applyFolderGrants, grantedDirs, insideGrants } from './ownPaths';
import { failed, Identity, orchestratorCaller } from './identity';
import { applyGrant, serviceName, serviceOf } from './grants';
import { describeRequest } from './permissions';
import { applyConsent, consentToRecord } from './consents';
import { allowResponse, applyActionGrant, equivalenceKey, grantableAction } from './actionGrants';
import { classifyForMember, exactServer, mcpIdentity, rulesOf, type PolicyProvider } from './policy';
import { baseProvider } from './providers';
import { MCP_AUTH_TOOL, PERMISSION_TOOL } from './prompt';
import type { TeamStore } from './store';

interface PendingRequest {
  /** The service whose reads this request is one of, when it is a read the user may grant (grants.ts). */
  readService?: string;
  /** What makes this request one decision with others of the member's: its read group, or the same tool and command or folders (`equivalenceKey`). */
  key: string;
  label: string;
  agentId: string;
  serverId: string;
  request: AgentPermissionRequest;
}

interface ApprovalsDeps {
  store: TeamStore;
  /** The API that reaches an agent on `serverId` (another host's client for a remote member). Default: the daemon's own. */
  apiOf?: (paseo: PaseoApi, serverId: string) => Promise<PaseoApi>;
  log?: (message: string) => void;
  /** Told when a member's waiting requests were answered here, so that the policy asks about its next read again (`PermissionPolicy.release`). */
  released?: (teamId: string, label: string, requestIds?: string[]) => void;
  /** Whether the service is signed in, in the team's project directory (`McpSignIn.status`, the same context `team_mcp_auth` signs in): an allow of a read says when it is not, so the orchestrator signs it in. */
  serviceStatus?: (service: string, cwd?: string) => Promise<{ connected: boolean } | undefined>;
  /** How long after sending the answers the host is asked, again and again, whether they were taken before they are left as unconfirmed (default 3 s). */
  confirmMs?: number;
}

/** The agents that can wait on the user in a team: its members that are not retired. The orchestrator's own prompts are in its own session. */
function membersOf(team: Team): Array<{ label: string; agentId: string; serverId: string }> {
  const orchestrator = orchestratorMember(team);
  return team.members
    .filter(m => m.agentId !== orchestrator?.agentId && !team.charter?.members.some(c => c.label === m.label && c.state === 'retired'))
    .map(m => ({ label: m.label, agentId: m.agentId, serverId: m.serverId }));
}

/** The outside service a request is for (Slack, Atlassian), when it is a tool of one: the question the user said yes to has to name it. */
function serviceAsked(team: Team, pending: PendingRequest): string | undefined {
  if (pending.readService) return pending.readService;
  const member = team.members.find(m => m.label === pending.label);
  const identity = member ? mcpIdentity(pending.request, baseProvider(member.provider) as PolicyProvider) : undefined;
  return identity ? serviceOf(exactServer(pending.request, baseProvider(member!.provider) as PolicyProvider, identity)) : undefined;
}

/** `{ readService }` when the request is a read of an external service that the user may grant (the communicator's `slack_read_channel`), else nothing. */
function readServiceOf(team: Team, label: string, request: AgentPermissionRequest): { readService: string } | undefined {
  const member = team.members.find(m => m.label === label);
  if (!member) return undefined;
  const found = classifyForMember(request as never, baseProvider(member.provider) as PolicyProvider, rulesOf(team.charter));
  return found.kind === 'external' && found.looksRead && !found.read ? { readService: found.service } : undefined;
}

/** A request the team's member waits on, with what it is one decision with. */
function pendingOf(team: Team, agent: Omit<PendingRequest, 'request' | 'readService' | 'key'>, request: AgentPermissionRequest): PendingRequest {
  const read = readServiceOf(team, agent.label, request);
  const member = team.members.find(m => m.label === agent.label);
  const key = read ? `read:${read.readService}` : member ? equivalenceKey(request, classifyForMember(request as never, baseProvider(member.provider) as PolicyProvider, rulesOf(team.charter))) : `id:${request.id}`;
  return { ...agent, request, ...read, key };
}

/** The folders an allow of this request would let the member reach: only a directory request the plugin can resolve (`external_directory` with plain paths); otherwise undefined and the allow is for this one request. */
const folderOf = (request: AgentPermissionRequest): string[] | undefined => (request.name === 'external_directory' ? grantedDirs(request) : undefined);

const FOLDER_SCOPE = (label: string) => `this folder and everything under it, for ${label}, always (saved for it: not asked again, across turns, restarts and a replaced agent)`;

/** What a yes to this request lets the member do: a read group, a folder or a command is saved for it (allow always); a post and a request that names nothing to save are this one request. */
function scopeOf(team: Team, p: PendingRequest): string {
  const consent = consentOf(team, p);
  if (consent && readStoredApproval(team.charter?.approval) !== 'manual') return `this one request, and your standing consent to every later ${consentWords(consent)} by the team, so it is not asked again (say so if you want to keep asking: it can be taken back)`;
  if (p.readService) return `read-only ${serviceName(p.readService)} access for ${p.label}, saved for it; posting always asks`;
  if (folderOf(p.request)) return FOLDER_SCOPE(p.label);
  return actionOf(team, p) ? `this command, for ${p.label}, always (saved for it: the same command is not asked again)` : 'this one request only';
}

/** The consent kind a request of this member falls under (a merge, a GitHub write, a post to an outside service), if any. */
function consentOf(team: Team, p: PendingRequest): string | undefined {
  const member = team.members.find(m => m.label === p.label);
  if (!member || p.readService) return undefined;
  const found = classifyForMember(p.request as never, baseProvider(member.provider) as PolicyProvider, rulesOf(team.charter));
  return consentToRecord(team, found);
}

const consentWords = (kind: string): string => kind === 'merge' ? 'merge of a pull request' : kind === 'github-write' ? 'GitHub comment, review or other write' : `post to ${serviceName(kind.replace(/^external:/, ''))}`;

/** The question put to the user, in one fixed shape: it names the member, the service, the request and the scope, and holds the ref. */
function permissionQuestion(q: { member: string; requestId: string; service: string | undefined; scope: string; what: string; ref: string }): string {
  return `Permission question. Member: ${q.member}. Service: ${q.service ?? 'none'}. Request: ${q.requestId}. Scope: ${q.scope}. ${q.member} asks to: ${q.what}. Allow it, yes or no? (ref ${q.ref})`;
}

/** `member` that asks, or answers, for every request that waits at once (a team member of that label is still its own). */
const ALL_MEMBERS = 'all';

/** The question for a batch: every request it covers, one entry each (member, service, request ids, scope, what it asks), under one ref. */
function batchQuestion(entries: Array<{ member: string; requestIds: string[]; service: string | undefined; scope: string; what: string }>, ref: string): string {
  const list = entries.map((e, i) => `(${i + 1}) Member: ${e.member}. Service: ${e.service ?? 'none'}. Request${e.requestIds.length === 1 ? '' : 's'}: ${e.requestIds.join(', ')}. Scope: ${e.scope}. ${e.member} asks to: ${e.what}.`).join(' ');
  return `Permission question for ${entries.length} ${entries.length === 1 ? 'request' : 'requests'}, all of them and no others. ${list} Allow all of them, yes or no? Say yes or approve all. (ref ${ref})`;
}

/**
 * A request that keeps its own question and its own yes whatever else is asked at once: an action on an outside service (a Slack or
 * Atlassian post, any other MCP tool of a service), a GitHub write run as a shell command, a plan, question or mode change. Outside
 * posting is never covered by an autopilot.
 */
function needsOwnYes(team: Team, pending: PendingRequest): boolean {
  if (pending.readService) return false;
  if (serviceAsked(team, pending) !== undefined) return true;
  const member = team.members.find(m => m.label === pending.label);
  if (!member) return true;
  const found = classifyForMember(pending.request as never, baseProvider(member.provider) as PolicyProvider, rulesOf(team.charter));
  return found.kind === 'external' || found.kind === 'gh-write' || found.kind === 'review-post' || found.kind === 'interaction';
}

/** What an allow of this request is sent as: "always" for everything but a post, a GitHub write, a plan, a question or a mode change (which ask each time). */
const allowOf = (team: Team, p: PendingRequest) => allowResponse(p.request, !needsOwnYes(team, p));

/** The request an allow is also kept for, as a grant for the member (an action that is not a folder, a read or a post), or undefined. */
function actionOf(team: Team, p: PendingRequest): AgentPermissionRequest | undefined {
  const member = team.members.find(m => m.label === p.label);
  if (!member || needsOwnYes(team, p)) return undefined;
  const found = classifyForMember(p.request as never, baseProvider(member.provider) as PolicyProvider, rulesOf(team.charter));
  return grantableAction(found, p.request) ? p.request : undefined;
}

type Target = { label: string; agentId: string; requestId: string };
/** The answers a call in this process is sending right now. A `sending` entry that is not here belongs to a call that is gone (the daemon restarted): it is recovered, not protected. */
const inFlight = new Set<string>();
/** How long after a call took an answer a send of it may still be on its way to the host, whatever became of the call (a daemon that stopped right after writing it). Paseo's client does not wait for the host to take a response, so nothing else tells a lost response from a late one. */
export const SEND_SETTLES_MS = 30_000;
const settled = (t: { at?: string }, now: number): boolean => t.at === undefined || !(now - Date.parse(t.at) < SEND_SETTLES_MS);
const sameTarget = (a: Target, b: Target): boolean => a.label === b.label && a.requestId === b.requestId;
/** A question whose approved answers are not all delivered: still owed, or taken by a call that has not finished. */
const owedOf = (ask: PermissionAsk): boolean => (ask.undelivered?.length ?? 0) > 0 || (ask.sending?.length ?? 0) > 0;
/**
 * The recorded questions: the newest 30 ordinary ones, and every question whose approved answers are still owed on top of them (those
 * neither count against the 30 nor are dropped by it).
 */
const capAsks = (asks: PermissionAsk[]): PermissionAsk[] => {
  const ordinary = asks.filter(a => !owedOf(a));
  const keep = new Set(ordinary.slice(Math.max(0, ordinary.length - 30)));
  return asks.filter(a => owedOf(a) || keep.has(a));
};

export class Approvals {
  constructor(private readonly deps: ApprovalsDeps) {}

  /** The requests the team's members wait on now, read from Paseo (what was answered elsewhere is not there). */
  async pending(paseo: PaseoApi, team: Team): Promise<PendingRequest[]> {
    return (await this.pendingRead(paseo, team)).found;
  }

  /** Like `pending`, and the members whose requests could not be read (they may still wait: that is not the same as having none). */
  private async pendingRead(paseo: PaseoApi, team: Team): Promise<{ found: PendingRequest[]; unreadable: Set<string> }> {
    const found: PendingRequest[] = [];
    const unreadable = new Set<string>();
    await Promise.all(membersOf(team).map(async agent => {
      try {
        const api = this.deps.apiOf ? await this.deps.apiOf(paseo, agent.serverId) : paseo;
        const ref = api.agents.ref(agent.agentId);
        await ref.refresh();
        for (const request of ref.pendingPermissions ?? []) found.push(pendingOf(team, agent, request as AgentPermissionRequest));
      } catch (error) {
        unreadable.add(agent.label);
        this.deps.log?.(`${team.name}/${agent.label}: could not read its pending requests: ${(error as Error).message}`);
      }
    }));
    return { found: found.sort((a, b) => a.label.localeCompare(b.label)), unreadable };
  }

  /**
   * Asks the host, now, whether one request still waits. This is what decides whether an answer is sent: Paseo takes a response to a
   * request once (its agent manager refuses a second while one is being submitted, and its session refuses a request that no longer
   * waits), so an answer is only ever sent for a request the host lists, and a request it no longer lists has been answered.
   */
  private async peek(paseo: PaseoApi, team: Team, target: Target): Promise<{ state: 'pending'; p: PendingRequest } | { state: 'answered' } | { state: 'unreadable'; why: string }> {
    const agent = membersOf(team).find(a => a.label === target.label && a.agentId === target.agentId);
    if (!agent) return { state: 'answered' };
    try {
      const api = this.deps.apiOf ? await this.deps.apiOf(paseo, agent.serverId) : paseo;
      const ref = api.agents.ref(agent.agentId);
      await ref.refresh();
      const request = (ref.pendingPermissions ?? []).find(r => r.id === target.requestId);
      return request ? { state: 'pending', p: pendingOf(team, agent, request as AgentPermissionRequest) } : { state: 'answered' };
    } catch (error) {
      return { state: 'unreadable', why: (error as Error).message };
    }
  }

  /** What the sidebar shows under Needs you: one line per request that still waits (the reads of one service, one line for the member), in the form of the `[permission]` notices (so a notice and its request are one line). */
  async needsYou(paseo: PaseoApi, team: Team): Promise<Array<{ member: string; text: string }>> {
    const lines: Array<{ member: string; text: string; ask: string }> = [];
    for (const p of await this.pending(paseo, team)) {
      const ask = `${p.label}:${p.key}`;
      if (lines.some(l => l.ask === ask)) continue;
      lines.push({ member: p.label, ask, text: p.readService ? `${p.label}: read-only ${serviceName(p.readService)} access (first request: ${describeRequest(p.request)})` : `${p.label}: ${describeRequest(p.request)}` });
    }
    return lines.map(({ member, text }) => ({ member, text }));
  }

  /** The request the user is asked about for `member`: a read of an outside service is one ask for the member and the service (the first request of the group), any other request is asked alone (`requestId` when the member has several). */
  private async choose(paseo: PaseoApi, team: Team, input: { member: string; requestId?: string }): Promise<{ chosen: PendingRequest; group: PendingRequest[] }> {
    const waiting = (await this.pending(paseo, team)).filter(p => p.label === input.member);
    if (waiting.length === 0) {
      throw new Error(`${input.member} has nothing pending: it may have been answered in Paseo or in its own pane, or it is not waiting on a permission request. Nothing was sent.`);
    }
    const chosen = input.requestId ? waiting.find(p => p.request.id === input.requestId)
      : new Set(waiting.map(p => p.key)).size === 1 ? waiting[0] : undefined;
    if (!chosen) {
      throw new Error(input.requestId
        ? `${input.member} has no pending request ${input.requestId}. Pending: ${waiting.map(p => `${p.request.id} (${describeRequest(p.request)})`).join('; ')}.`
        : `${input.member} waits on ${waiting.length} requests: say which with requestId, one at a time. ${waiting.map(p => `${p.request.id}: ${describeRequest(p.request)}`).join('; ')}.`);
    }
    return { chosen, group: waiting.filter(p => p.key === chosen.key) };
  }

  /**
   * Records the question for what `member` waits on and gives the text to put to the user. The yes that allows it must answer a question
   * holding this `ref` (unpredictable, made here), so a yes to anything else, or to another request or service, never allows it.
   */
  async ask(paseo: PaseoApi, team: Team, input: { member: string; requestId?: string }): Promise<{ ref: string; question: string; requestId: string; separately?: string[] }> {
    if (input.member === ALL_MEMBERS && !team.members.some(m => m.label === ALL_MEMBERS)) return this.askAll(paseo, team);
    const { chosen, group } = await this.choose(paseo, team, input);
    const service = serviceAsked(team, chosen);
    const ref = randomBytes(4).toString('hex');
    const what = chosen.readService ? `read-only ${serviceName(chosen.readService)} access (reading and searching, never posting; ${group.length === 1 ? 'one request' : `${group.length} requests`} wait now, first: ${describeRequest(chosen.request)})` : `${describeRequest(chosen.request)}${service ? ` (${serviceName(service)})` : ''}${group.length > 1 ? ` (${group.length} identical requests wait; one yes answers them all)` : ''}`;
    const scope = scopeOf(team, chosen);
    const question = permissionQuestion({ member: chosen.label, requestId: chosen.request.id, service: service ? serviceName(service) : undefined, scope, what, ref });
    const ask: PermissionAsk = { ref, label: chosen.label, agentId: chosen.agentId, requestId: chosen.request.id, ...(service ? { service } : {}), ...(chosen.readService ? { read: true } : {}), question, askedAt: new Date().toISOString() };
    this.deps.store.update(team.id, current => {
      const kept = (current.permissionAsks ?? []).filter(a => owedOf(a) || (a.spentBy === undefined && !(a.agentId === ask.agentId && a.service === ask.service && !!a.read === !!ask.read && (ask.read || a.requestId === ask.requestId))));
      current.permissionAsks = capAsks([...kept, ask]);
    });
    return { ref, requestId: chosen.request.id, question };
  }

  /**
   * One question for everything that waits now (member "all"): every request of every member, the reads of one service as one entry, under
   * one ref. A request for an action on an outside service that is not a read (a post) is left out: it keeps its own question and its own
   * yes, and is named in `separately`. What arrives after this question is not in it.
   */
  private async askAll(paseo: PaseoApi, team: Team): Promise<{ ref: string; question: string; requestId: string; separately?: string[] }> {
    const waiting = await this.pending(paseo, team);
    if (waiting.length === 0) throw new Error('Nothing is waiting on the user: the requests may have been answered in Paseo or in the members\' panes. Nothing was sent.');
    const own = (p: PendingRequest) => needsOwnYes(team, p);
    const covered = waiting.filter(p => !own(p));
    const separately = waiting.filter(own).map(p => `${p.label}: ${p.request.id}: ${describeRequest(p.request)} (needs its own yes: call ${PERMISSION_TOOL} with member "${p.label}", requestId "${p.request.id}", no answer)`);
    if (covered.length === 0) throw new Error(`Everything that waits asks to act on an outside service, and each of those needs its own question: ${separately.join('; ')}. Nothing was recorded.`);
    const items: PermissionBatchItem[] = [];
    const keys: string[] = [];
    const entries: Array<{ member: string; requestIds: string[]; service: string | undefined; scope: string; what: string }> = [];
    for (const p of covered) {
      const at = keys.indexOf(`${p.label}:${p.key}`);
      if (at >= 0) { items[at]!.requestIds.push(p.request.id); entries[at]!.requestIds.push(p.request.id); continue; }
      keys.push(`${p.label}:${p.key}`);
      const service = serviceAsked(team, p);
      items.push({ label: p.label, agentId: p.agentId, requestIds: [p.request.id], ...(service ? { service } : {}), ...(p.readService ? { read: true } : {}) });
      entries.push({
        member: p.label, requestIds: [p.request.id], service: service ? serviceName(service) : undefined,
        scope: scopeOf(team, p),
        what: p.readService ? `read-only ${serviceName(p.readService)} access (reading and searching, never posting; first: ${describeRequest(p.request)})` : describeRequest(p.request),
      });
    }
    const ref = randomBytes(4).toString('hex');
    const question = batchQuestion(entries, ref);
    const ask: PermissionAsk = { ref, label: ALL_MEMBERS, agentId: ALL_MEMBERS, requestId: ALL_MEMBERS, batch: items, question, askedAt: new Date().toISOString() };
    this.deps.store.update(team.id, current => {
      current.permissionAsks = capAsks([...(current.permissionAsks ?? []).filter(a => owedOf(a) || (a.spentBy === undefined && a.batch === undefined)), ask]);
    });
    return { ref, requestId: ALL_MEMBERS, question, ...(separately.length ? { separately } : {}) };
  }

  /**
   * The user's answer to a batch question. A deny needs nothing and refuses everything that waits. An allow needs the ref of a recorded
   * batch question and the user's own reply to it: any clear yes (`replyKind`: "yes", "approve all", "yes approve coder-1"), the first decisive reply after it while the requests wait, used once. It allows exactly the
   * requests the question listed. Each request is delivered on its own: one that fails (the member's host is unreachable) stays listed
   * as undelivered, the others go through, and calling again with the same ref delivers the rest under the same yes (it never needs
   * a second one and never adds a request the question did not list). A request answered elsewhere is dropped.
   */
  private async answerAll(paseo: PaseoApi, team: Team, orchestratorAgentId: string, input: { answer: 'allow' | 'deny'; ref?: string; message?: string }): Promise<{ answered: string[]; member: string; answer: string; granted?: string; signIn?: string; failed?: string[]; retry?: string }> {
    const { found: waiting, unreadable } = await this.pendingRead(paseo, team);
    let targets: Array<{ label: string; agentId: string; requestId: string }>;
    const grants: Array<{ label: string; agentId: string; service: string }> = [];
    let ask: PermissionAsk | undefined;
    let retrying = false;
    if (input.answer === 'allow') {
      if (!input.ref) throw new Error(`An allow needs the question the user answered: call ${PERMISSION_TOOL} with member "${ALL_MEMBERS}" and no answer first, put its question to the user word for word, as a message of its own, and give its ref with their yes. Nothing was sent.`);
      ask = (team.permissionAsks ?? []).find(a => a.ref === input.ref);
      if (!ask?.batch) throw new Error(`No batch question ${input.ref} was recorded. Ask again (call ${PERMISSION_TOOL} with member "${ALL_MEMBERS}" and no answer). Nothing was sent.`);
      if (ask.spentBy !== undefined) {
        // The yes was given and recorded; what could not be delivered then is delivered now, and nothing else.
        // A claim left by a call that is gone (the daemon stopped between taking an answer and hearing back) goes back on the owed list once its send can no longer be on its way; whether it was sent is settled by what the host lists as waiting, asked right before any send. A younger claim is left alone: its send may still be arriving.
        const refNow = ask.ref;
        const now = Date.now();
        this.deps.store.update(team.id, current => {
          const recorded = (current.permissionAsks ?? []).find(a => a.ref === refNow);
          const orphans = (recorded?.sending ?? []).filter(t => !inFlight.has(`${team.id}|${refNow}|${t.label}|${t.requestId}`) && settled(t, now));
          if (!recorded || !orphans.length) return;
          recorded.sending = recorded.sending!.filter(t => !orphans.includes(t));
          if (!recorded.sending.length) delete recorded.sending;
          recorded.undelivered = [...(recorded.undelivered ?? []), ...orphans.filter(o => !(recorded.undelivered ?? []).some(u => sameTarget(u, o)))];
        });
        ask = (this.deps.store.get(team.id)?.permissionAsks ?? []).find(a => a.ref === refNow) ?? ask;
        // What a call took a moment ago may have reached the host since: one the host no longer lists is delivered.
        for (const t of (ask.sending ?? []).filter(s => !inFlight.has(`${team.id}|${refNow}|${s.label}|${s.requestId}`))) {
          if ((await this.peek(paseo, team, t)).state !== 'answered') continue;
          this.deps.store.update(team.id, current => {
            const recorded = (current.permissionAsks ?? []).find(a => a.ref === refNow);
            if (!recorded?.sending) return;
            recorded.sending = recorded.sending.filter(s => !sameTarget(s, t));
            if (!recorded.sending.length) delete recorded.sending;
          });
          this.deps.released?.(team.id, t.label, [t.requestId]);
        }
        ask = (this.deps.store.get(team.id)?.permissionAsks ?? []).find(a => a.ref === refNow) ?? ask;
        if (!ask.undelivered?.length) {
          if (ask.sending?.length) throw new Error(`The question ${input.ref} has ${ask.sending.length} answer(s) that were sent a moment ago or are being sent, and the host still lists them as waiting: they may still be arriving. Nothing was sent by this call. Call again in ${Math.ceil(SEND_SETTLES_MS / 1000)} seconds: what the host no longer lists is delivered, and what it still lists is sent then, once.`);
          throw new Error(`The question ${input.ref} was already answered. Ask the user again. Nothing was sent.`);
        }
        targets = ask.undelivered.map(t => ({ ...t }));
        retrying = true;
      } else {
        if (!ask.question) throw new Error(`The question ${input.ref} has no recorded text, so no reply can be matched to it. Ask again. Nothing was sent.`);
        targets = [];
        for (const item of ask.batch) {
          if (team.members.find(m => m.label === item.label)?.agentId !== item.agentId) continue;
          for (const requestId of item.requestIds) targets.push({ label: item.label, agentId: item.agentId, requestId });
          if (item.read) grants.push({ label: item.label, agentId: item.agentId, service: item.service! });
        }
        const live = targets.filter(t => waiting.some(p => p.label === t.label && p.request.id === t.requestId) || unreadable.has(t.label));
        if (live.length === 0) throw new Error('Every request that question listed was answered in Paseo or in the members\' panes. Nothing was sent.');
        const { orchestrator } = team;
        const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
        const confirmation = await confirmedByUser(paseo, orchestratorAgentId, [ask.ref], boundary, undefined, team.permissionConfirmedBy, {
          tool: PERMISSION_TOOL,
          question: ask.question,
          clicks: true,
          yes: text => replyKind(text) === 'yes',
          reads: replyKind,
          ask: `Put the question from ${PERMISSION_TOOL} (member "${ALL_MEMBERS}", no answer) to the user word for word, the ref included, as a message of its own with nothing added before or after it; then end your turn. Any later reply of the user's that is a yes counts ("yes", "approve all", "yes approve coder-1"), while the requests still wait.`,
        });
        if (!confirmation.ok) throw new Error(`${confirmation.reason} Nothing was sent.`);
        // A yes that names members answers for those of the question only (and is no yes for a member the question did not list).
        const named = mentioned(confirmation.reply, team.members.map(m => m.label));
        if (named.length) {
          const listed = named.filter(label => targets.some(t => t.label === label));
          if (listed.length === 0) throw new Error(`The user's yes names ${named.join(', ')}, who ${named.length === 1 ? 'is' : 'are'} not in that question (it lists ${[...new Set(targets.map(t => t.label))].join(', ')}). Nothing was sent. Ask again.`);
          targets = targets.filter(t => listed.includes(t.label));
          for (let i = grants.length - 1; i >= 0; i--) if (!listed.includes(grants[i]!.label)) grants.splice(i, 1);
        }
        const actions = targets.flatMap(t => { const p = waiting.find(w => w.label === t.label && w.request.id === t.requestId); const request = p && actionOf(team, p); return request ? [{ label: t.label, agentId: t.agentId, request }] : []; });
        const folders = targets.flatMap(t => { const p = waiting.find(w => w.label === t.label && w.request.id === t.requestId); const dirs = p && folderOf(p.request); return dirs ? [{ label: t.label, agentId: t.agentId, dirs }] : []; });
        // The yes is used up here, once, and what it allows is recorded with it: every listed request, delivered below one by one.
        let spent = false;
        const askRef = ask.ref;
        this.deps.store.update(team.id, current => {
          const recorded = (current.permissionAsks ?? []).find(a => a.ref === askRef);
          if (!recorded || recorded.spentBy !== undefined || current.permissionConfirmedBy === confirmation.anchor) { spent = true; return; }
          recorded.spentBy = confirmation.anchor;
          recorded.undelivered = targets.map(t => ({ ...t }));
          current.permissionConfirmedBy = confirmation.anchor;
          for (const grant of grants) applyGrant(current, grant, grant.service, confirmation.anchor);
          for (const folder of folders) applyFolderGrants(current, folder, folder.dirs, confirmation.anchor);
          for (const action of actions) applyActionGrant(current, action, action.request, confirmation.anchor);
        });
        if (spent) throw new Error('That question or that yes was already used. Ask the user again. Nothing was sent.');
      }
    } else {
      targets = waiting.map(p => ({ label: p.label, agentId: p.agentId, requestId: p.request.id }));
      if (targets.length === 0 && unreadable.size === 0) throw new Error('Nothing is waiting on the user. Nothing was sent.');
    }
    const answered: string[] = [];
    const failed: string[] = [];
    const stillOwed: Target[] = [];
    const sent: Array<Target & { text: string }> = [];
    const labels = new Set<string>();
    const answeredIds = new Set<string>();
    const askRef = ask?.ref;
    // Each request is taken off the question's owed list in the store before it is sent, and only the call that took it sends it: an answer reaches a member at most once, however slow another call is. A failed send puts it back.
    const take = (target: Target): boolean => {
      if (!askRef) return true;
      let taken = false;
      this.deps.store.update(team.id, current => {
        const recorded = (current.permissionAsks ?? []).find(a => a.ref === askRef);
        const at = recorded?.undelivered?.findIndex(t => sameTarget(t, target)) ?? -1;
        if (!recorded || at < 0) return;
        recorded.undelivered!.splice(at, 1);
        if (!recorded.undelivered!.length) delete recorded.undelivered;
        recorded.sending = [...(recorded.sending ?? []), { ...target, at: new Date().toISOString() }];
        inFlight.add(`${team.id}|${askRef}|${target.label}|${target.requestId}`);
        taken = true;
      });
      return taken;
    };
    const finish = (target: Target, undelivered: boolean): void => {
      if (!askRef) return;
      inFlight.delete(`${team.id}|${askRef}|${target.label}|${target.requestId}`);
      this.deps.store.update(team.id, current => {
        const recorded = (current.permissionAsks ?? []).find(a => a.ref === askRef);
        if (!recorded) return;
        recorded.sending = (recorded.sending ?? []).filter(t => !sameTarget(t, target));
        if (!recorded.sending.length) delete recorded.sending;
        if (undelivered) recorded.undelivered = [...(recorded.undelivered ?? []), { ...target }];
      });
    };
    for (const target of targets) {
      if (!take(target)) continue;
      // Right before the send, the host is asked whether the request still waits: an answered one is delivered, not sent again.
      const seen = await this.peek(paseo, team, target);
      if (seen.state === 'answered') { finish(target, false); continue; }
      if (seen.state === 'unreadable') {
        finish(target, true);
        stillOwed.push(target);
        failed.push(`${target.label}: ${target.requestId}: could not be read (its host may be unreachable)`);
        continue;
      }
      const p = seen.p;
      try {
        const api = this.deps.apiOf ? await this.deps.apiOf(paseo, p.serverId) : paseo;
        await api.agents.ref(p.agentId).respondToPermission({ requestId: p.request.id, response: input.answer === 'allow' ? allowOf(team, p) : { behavior: 'deny', message: input.message ?? 'The user said no.' } });
        // Paseo's client does not wait for the host: a send that returned is not a delivery, so it is not answered yet. The claim stays until the host stops listing the request (below).
        sent.push({ ...target, text: `${p.label}: ${p.request.id}: ${describeRequest(p.request)}` });
      } catch (error) {
        finish(target, true);
        stillOwed.push(target);
        failed.push(`${p.label}: ${p.request.id}: ${(error as Error).message}`);
        this.deps.log?.(`${p.label}: the answer to ${p.request.id} could not be delivered: ${(error as Error).message}`);
      }
    }
    // Delivered means the host no longer lists the request. One it still lists (or cannot be asked about) after a moment stays claimed, with the time it was sent: a later call under the same ref drops it once the host stops listing it, and sends it again only after the window, when it still lists it.
    const unconfirmed: string[] = [];
    if (sent.length) {
      const open = new Set(sent);
      const until = Date.now() + (this.deps.confirmMs ?? 3_000);
      for (;;) {
        for (const target of [...open]) {
          if ((await this.peek(paseo, team, target)).state !== 'answered') continue;
          open.delete(target);
          finish(target, false);
          answered.push(target.text);
          labels.add(target.label);
          answeredIds.add(target.requestId);
        }
        if (open.size === 0 || Date.now() >= until) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      for (const target of open) {
        if (askRef) inFlight.delete(`${team.id}|${askRef}|${target.label}|${target.requestId}`);
        unconfirmed.push(`${target.label}: ${target.requestId}`);
      }
    }
    if (retrying && answered.length === 0 && failed.length === 0 && unconfirmed.length === 0) throw new Error(`Nothing is left for the question ${input.ref} to deliver: its answers were sent, or another call is sending them. Nothing was sent by this call. Look at what waits (${PERMISSION_TOOL} with no member) and ask again only if something still does.`);
    for (const label of labels) this.deps.released?.(team.id, label, [...answeredIds]);
    const signIns: string[] = [];
    if (input.answer === 'allow') {
      for (const service of new Set(grants.map(g => g.service))) {
        const state = await this.deps.serviceStatus?.(service, team.directory).catch(() => undefined);
        if (state && !state.connected) signIns.push(`${serviceName(service)} is not signed in: call ${MCP_AUTH_TOOL} (service "${service}")`);
      }
    }
    this.deps.log?.(`${[...labels].join(', ') || 'no member'}: ${answered.length} request(s) ${input.answer === 'allow' ? 'allowed' : 'denied'} through the orchestrator in one batch, on the user's word${failed.length ? `; ${failed.length} not delivered` : ''}`);
    const retry = input.answer === 'allow' && stillOwed.length ? `Call ${PERMISSION_TOOL} again with member "${ALL_MEMBERS}", answer allow and the same ref to deliver the rest: the user's yes is recorded and is not asked for again. It sends only what the question listed.` : undefined;
    if (answered.length === 0 && unconfirmed.length === 0 && failed.length > 0) throw new Error(`Nothing could be delivered: ${failed.join('; ')}. ${retry ?? ''}`.trim());
    return { answered, member: ALL_MEMBERS, answer: input.answer, ...(grants.length ? { granted: grants.map(g => `${g.label}: read-only ${serviceName(g.service)} access`).join('; ') } : {}), ...(signIns.length ? { signIn: signIns.join('; ') } : {}), ...(unconfirmed.length ? { unconfirmed, note: input.answer === 'allow'
      ? `Sent, but the host still lists ${unconfirmed.join(', ')} as waiting (it may not have received the answer yet), so they are not answered. Call ${PERMISSION_TOOL} again with member "${ALL_MEMBERS}", answer allow and the same ref: what the host no longer lists is marked delivered, what it still lists after ${Math.ceil(SEND_SETTLES_MS / 1000)} seconds is sent again, once. Nothing is assumed delivered.`
      : `The no was sent, but the host still lists ${unconfirmed.join(', ')} as waiting (it may not have received it yet), so they are not answered. Do not answer allow: nobody said yes. Call ${PERMISSION_TOOL} again with member "${ALL_MEMBERS}", answer deny (no ref): it denies what the host still lists, and nothing it no longer lists.` } : {}), ...(failed.length ? { failed, ...(retry ? { retry } : {}) } : {}) };
  }

  /**
   * Gives the user's answer to what `member` waits on. A deny needs nothing. An allow needs `ref`, the recorded question for exactly that
   * request (or read group), and the user's own yes to a question that held it; the question is used up in one checked update, so a
   * second call, or a yes to anything else, allows nothing. A read group's allow answers every read of that service that waits and is
   * saved as the member's read grant for the service the question named (never for posting).
   */
  async answer(paseo: PaseoApi, team: Team, orchestratorAgentId: string, input: { member: string; answer: 'allow' | 'deny'; ref?: string; requestId?: string; message?: string }): Promise<{ answered: string[]; member: string; answer: string; granted?: string; signIn?: string }> {
    if (input.member === ALL_MEMBERS && !team.members.some(m => m.label === ALL_MEMBERS)) return this.answerAll(paseo, team, orchestratorAgentId, input);
    let chosen: PendingRequest;
    let group: PendingRequest[];
    let dirs: string[] | undefined;
    if (input.answer === 'allow') {
      if (!input.ref) throw new Error(`An allow needs the question the user answered: call ${PERMISSION_TOOL} with member "${input.member}" and no answer first, put its question to the user word for word, as a message of its own, and give its ref with their yes. Nothing was sent.`);
      const ask = (team.permissionAsks ?? []).find(a => a.ref === input.ref);
      const member = team.members.find(m => m.label === input.member);
      if (!ask || ask.label !== input.member || ask.agentId !== member?.agentId) throw new Error(`No question ${input.ref} was recorded for ${input.member}'s current agent. Ask again. Nothing was sent.`);
      if (ask.spentBy !== undefined) throw new Error(`The question ${input.ref} was already answered. Ask the user again. Nothing was sent to ${input.member}.`);
      if (input.requestId && input.requestId !== ask.requestId) throw new Error(`The question ${input.ref} is for request ${ask.requestId}, not ${input.requestId}. Nothing was sent.`);
      if (!ask.question) throw new Error(`The question ${input.ref} was recorded before the plugin kept its text, so no reply can be matched to it. Ask again (call ${PERMISSION_TOOL} with member "${input.member}" and no answer). Nothing was sent.`);
      const waiting = (await this.pending(paseo, team)).filter(p => p.label === input.member);
      const found = ask.read ? waiting.find(p => p.readService === ask.service) : waiting.find(p => p.request.id === ask.requestId);
      if (!found) throw new Error(`${input.member} no longer waits on ${ask.read ? `${serviceName(ask.service!)} reads` : ask.requestId}: it was answered in Paseo or in its own pane. Nothing was sent.`);
      chosen = found;
      group = waiting.filter(p => p.key === found.key);
      const { orchestrator } = team;
      const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
      const confirmation = await confirmedByUser(paseo, orchestratorAgentId, [ask.ref], boundary, undefined, team.permissionConfirmedBy, {
        tool: PERMISSION_TOOL,
        question: ask.question,
        clicks: true,
        yes: text => replyKind(text) === 'yes',
        reads: replyKind,
        ask: `Put the question from ${PERMISSION_TOOL} (member "${input.member}", no answer) to the user word for word, the ref and request id included, as a message of its own with nothing added before or after it; then end your turn. Any later reply of the user's that is a yes counts ("yes", "approve", "yes approve ${input.member}"), while the request still waits.`,
      });
      if (!confirmation.ok) throw new Error(`${confirmation.reason} Nothing was sent to ${input.member}.`);
      const named = mentioned(confirmation.reply, team.members.map(m => m.label));
      if (named.length && !named.includes(input.member)) throw new Error(`The user's yes names ${named.join(', ')}, not ${input.member}, the member this question is for. Nothing was sent to ${input.member}. Ask again.`);
      dirs = ask.read ? undefined : folderOf(found.request);
      const covered = dirs;
      if (covered) group = [found, ...waiting.filter(p => p !== found && p.request.name === 'external_directory' && insideGrants(p.request, covered))];
      // The question and the yes are used up here, in one update that checks both are still unused (two calls on one yes allow once); a read grant, for the service the question named, is recorded in the same update.
      let spent = false;
      this.deps.store.update(team.id, current => {
        const recorded = (current.permissionAsks ?? []).find(a => a.ref === ask.ref);
        if (!recorded || recorded.spentBy !== undefined || current.permissionConfirmedBy === confirmation.anchor) { spent = true; return; }
        recorded.spentBy = confirmation.anchor;
        current.permissionConfirmedBy = confirmation.anchor;
        if (ask.read) applyGrant(current, chosen, ask.service!, confirmation.anchor);
        if (dirs) applyFolderGrants(current, chosen, dirs, confirmation.anchor);
        for (const p of group) { const request = actionOf(team, p); if (request) applyActionGrant(current, p, request, confirmation.anchor); }
        const consent = consentOf(team, chosen);
        if (consent && current.charter && readStoredApproval(current.charter.approval) !== 'manual') applyConsent(current, consent, confirmation.anchor, 'answer');
      });
      if (spent) throw new Error(`That question or that yes was already used. Ask the user again. Nothing was sent to ${input.member}.`);
    } else {
      ({ chosen, group } = await this.choose(paseo, team, input));
    }
    const what = chosen.readService ? `read-only ${serviceName(chosen.readService)} access` : describeRequest(chosen.request);
    const api = this.deps.apiOf ? await this.deps.apiOf(paseo, chosen.serverId) : paseo;
    const ref = api.agents.ref(chosen.agentId);
    for (const p of group) {
      await ref.respondToPermission({ requestId: p.request.id, response: input.answer === 'allow' ? allowOf(team, p) : { behavior: 'deny', message: input.message ?? 'The user said no.' } });
    }
    this.deps.released?.(team.id, input.member, group.map(p => p.request.id));
    const signedIn = input.answer === 'allow' && chosen.readService ? await this.deps.serviceStatus?.(chosen.readService, team.directory).catch(() => undefined) : undefined;
    this.deps.log?.(`${input.member}: ${what} ${input.answer === 'allow' ? 'allowed' : 'denied'} through the orchestrator, on the user's word`);
    return { answered: group.map(p => `${p.request.id}: ${describeRequest(p.request)}`), member: input.member, answer: input.answer, ...(input.answer === 'allow' && chosen.readService ? { granted: `read-only ${serviceName(chosen.readService)} access` } : {}), ...(input.answer === 'allow' && dirs ? { granted: `${dirs.join(', ')} and everything under it, for ${input.member}` } : {}), ...(signedIn && !signedIn.connected ? { signIn: `${serviceName(chosen.readService!)} is not signed in: call ${MCP_AUTH_TOOL} (service "${chosen.readService}"), give the user the link, and wait until it is connected.` } : {}) };
  }
}

/** What the user is asked: one row per member and service for the reads (with every request id of it), one row per other request. */
function groupsOf(pending: PendingRequest[]): Array<{ member: string; requestId: string; asks: string; group?: string; requestIds?: string[] }> {
  const rows: Array<{ key: string; member: string; requestId: string; asks: string; group?: string; requestIds?: string[] }> = [];
  for (const p of pending) {
    const same = rows.find(r => r.key === `${p.label}:${p.key}`);
    if (same) { (same.requestIds ??= [same.requestId]).push(p.request.id); continue; }
    rows.push({ key: `${p.label}:${p.key}`, member: p.label, requestId: p.request.id, asks: describeRequest(p.request), ...(p.readService ? { group: `read-only ${serviceName(p.readService)} access`, requestIds: [p.request.id] } : {}) });
  }
  return rows.map(({ key: _key, ...row }) => row);
}

export function permissionTool(store: TeamStore, approvals: Approvals, identity: Identity = new Identity({ store })) {
  return defineAgentTool({
    name: PERMISSION_TOOL,
    title: 'Permission requests of the team\'s members',
    description: 'Orchestrator only. Carries the user\'s yes or no to a member\'s waiting request, in three steps. (1) No input: lists what waits (read from Paseo now). (2) `member` (and `requestId` when it has several), no answer: records the question for that request and returns it; put it to the user word for word, ref included, and end your turn. (3) After the user\'s own reply: `member`, `answer` "allow" with that `ref`, or "deny" (needs no ref and no yes). An allow is accepted only for a recorded question the user answered with a yes, once; the plugin checks the conversation itself.',
    input: z.object({
      member: z.string().optional().describe('The member that waits (communicator)'),
      answer: z.enum(['allow', 'deny']).optional().describe('The user\'s answer for that member'),
      requestId: z.string().optional().describe('One request, when the member has several'),
      ref: z.string().optional().describe('With allow: the ref of the question the user answered'),
      message: z.string().optional().describe('With deny: what the member is told'),
    }),
    execute: async (input, context) => {
      const caller = await orchestratorCaller(identity, PERMISSION_TOOL, context);
      if (failed(caller)) return caller;
      try {
        if (input.answer && !input.member) throw new Error('Say which member the answer is for (`member`); list first with no input.');
        if (input.member && !input.answer) {
          const asked = await approvals.ask(context.paseo, caller.team, { member: input.member, ...(input.requestId ? { requestId: input.requestId } : {}) });
          return { text: JSON.stringify({ asked: { ...asked, say: 'Put this question to the user word for word, as a message of its own with nothing before or after it, then end your turn. When they answer, call this tool again with member, answer and this ref.' } }) };
        }
        const answered = input.answer ? await approvals.answer(context.paseo, caller.team, context.agent.id, { member: input.member!, answer: input.answer, ...(input.ref ? { ref: input.ref } : {}), ...(input.requestId ? { requestId: input.requestId } : {}), ...(input.message ? { message: input.message } : {}) }) : undefined;
        const team = store.get(caller.team.id) ?? caller.team;
        const pending = await approvals.pending(context.paseo, team);
        const waiting = groupsOf(pending);
        // Said here, not in the tool's description (a changed description of a bound tool needs an opencode restart).
        const batch = waiting.length > 1 ? `${waiting.length} requests wait: member "${ALL_MEMBERS}" and no answer records one question for all of them (a post to an outside service keeps its own); a plain yes or "approve all" to it allows exactly those.` : undefined;
        return { text: JSON.stringify({ ...(answered ? { answered } : {}), waiting, ...(batch ? { batch } : {}) }) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
