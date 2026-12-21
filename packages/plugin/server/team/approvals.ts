// A member's permission request, answered from the team's own orchestrator (G7, C11): the user reads what it asks in the orchestrator's
// conversation, says yes or no there, and `team_permission` carries it to the waiting member, so nobody opens the member's pane or Paseo.
// The plugin never decides: an allow is accepted only after the user said yes to the orchestrator in their own words (the same check
// `approve_team` has, confirm.ts), once per message; a deny needs nothing, since it only keeps the member waiting no longer than the
// user wanted. A request answered elsewhere (Paseo, the member's pane) is no longer pending, and the tool says so.
import type { PaseoApi } from '@getpaseo/client';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { orchestratorMember, type PermissionAsk, type Team } from '../model';
import { confirmedByUser } from './confirm';
import { failed, Identity, orchestratorCaller } from './identity';
import { applyGrant, serviceName, serviceOf } from './grants';
import { describeRequest } from './permissions';
import { classify, exactServer, mcpIdentity, rulesOf, type PolicyProvider } from './policy';
import { baseProvider } from './providers';
import { MCP_AUTH_TOOL, PERMISSION_TOOL } from './prompt';
import type { TeamStore } from './store';

export interface PendingRequest {
  /** The service whose reads this request is one of, when it is a read the user may grant (grants.ts). */
  readService?: string;
  label: string;
  agentId: string;
  serverId: string;
  request: AgentPermissionRequest;
}

export interface ApprovalsDeps {
  store: TeamStore;
  /** The API that reaches an agent on `serverId` (another host's client for a remote member). Default: the daemon's own. */
  apiOf?: (paseo: PaseoApi, serverId: string) => Promise<PaseoApi>;
  log?: (message: string) => void;
  /** Told when a member's waiting requests were answered here, so that the policy asks about its next read again (`PermissionPolicy.release`). */
  released?: (teamId: string, label: string) => void;
  /** Whether the service is signed in, in the team's project directory (`McpSignIn.status`, the same context `team_mcp_auth` signs in): an allow of a read says when it is not, so the orchestrator signs it in. */
  serviceStatus?: (service: string, cwd?: string) => Promise<{ connected: boolean } | undefined>;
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
  const found = classify(request as never, baseProvider(member.provider) as PolicyProvider, rulesOf(team.charter));
  return found.kind === 'external' && found.looksRead && !found.read ? { readService: found.service } : undefined;
}

/** The question put to the user, in one fixed shape: it names the member, the service, the request and the scope, and holds the ref. */
export function permissionQuestion(q: { member: string; requestId: string; service: string | undefined; scope: string; what: string; ref: string }): string {
  return `Permission question. Member: ${q.member}. Service: ${q.service ?? 'none'}. Request: ${q.requestId}. Scope: ${q.scope}. ${q.member} asks to: ${q.what}. Allow it, yes or no? (ref ${q.ref})`;
}

export class Approvals {
  constructor(private readonly deps: ApprovalsDeps) {}

  /** The requests the team's members wait on now, read from Paseo (what was answered elsewhere is not there). */
  async pending(paseo: PaseoApi, team: Team): Promise<PendingRequest[]> {
    const found: PendingRequest[] = [];
    await Promise.all(membersOf(team).map(async agent => {
      try {
        const api = this.deps.apiOf ? await this.deps.apiOf(paseo, agent.serverId) : paseo;
        const ref = api.agents.ref(agent.agentId);
        await ref.refresh();
        for (const request of ref.pendingPermissions ?? []) found.push({ ...agent, request: request as AgentPermissionRequest, ...readServiceOf(team, agent.label, request as AgentPermissionRequest) });
      } catch (error) {
        this.deps.log?.(`${team.name}/${agent.label}: could not read its pending requests: ${(error as Error).message}`);
      }
    }));
    return found.sort((a, b) => a.label.localeCompare(b.label));
  }

  /** What the sidebar shows under Needs you: one line per request that still waits (the reads of one service, one line for the member), in the form of the `[permission]` notices (so a notice and its request are one line). */
  async needsYou(paseo: PaseoApi, team: Team): Promise<Array<{ member: string; text: string }>> {
    const lines: Array<{ member: string; text: string; ask: string }> = [];
    for (const p of await this.pending(paseo, team)) {
      const ask = p.readService ? `${p.label}:read:${p.readService}` : p.request.id;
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
    const reads = new Set(waiting.map(p => p.readService));
    const chosen = input.requestId ? waiting.find(p => p.request.id === input.requestId)
      : waiting.length === 1 || (reads.size === 1 && !reads.has(undefined)) ? waiting[0] : undefined;
    if (!chosen) {
      throw new Error(input.requestId
        ? `${input.member} has no pending request ${input.requestId}. Pending: ${waiting.map(p => `${p.request.id} (${describeRequest(p.request)})`).join('; ')}.`
        : `${input.member} waits on ${waiting.length} requests: say which with requestId, one at a time. ${waiting.map(p => `${p.request.id}: ${describeRequest(p.request)}`).join('; ')}.`);
    }
    return { chosen, group: chosen.readService ? waiting.filter(p => p.readService === chosen.readService) : [chosen] };
  }

  /**
   * Records the question for what `member` waits on and gives the text to put to the user. The yes that allows it must answer a question
   * holding this `ref` (unpredictable, made here), so a yes to anything else, or to another request or service, never allows it.
   */
  async ask(paseo: PaseoApi, team: Team, input: { member: string; requestId?: string }): Promise<{ ref: string; question: string; requestId: string }> {
    const { chosen, group } = await this.choose(paseo, team, input);
    const service = serviceAsked(team, chosen);
    const ref = randomBytes(4).toString('hex');
    const what = chosen.readService ? `read-only ${serviceName(chosen.readService)} access (reading and searching, never posting; ${group.length === 1 ? 'one request' : `${group.length} requests`} wait now, first: ${describeRequest(chosen.request)})` : `${describeRequest(chosen.request)}${service ? ` (${serviceName(service)})` : ''}`;
    const scope = chosen.readService ? `read-only ${serviceName(chosen.readService)} access for ${chosen.label}, saved for it; posting always asks` : 'this one request only';
    const question = permissionQuestion({ member: chosen.label, requestId: chosen.request.id, service: service ? serviceName(service) : undefined, scope, what, ref });
    const ask: PermissionAsk = { ref, label: chosen.label, agentId: chosen.agentId, requestId: chosen.request.id, ...(service ? { service } : {}), ...(chosen.readService ? { read: true } : {}), question, askedAt: new Date().toISOString() };
    this.deps.store.update(team.id, current => {
      const kept = (current.permissionAsks ?? []).filter(a => a.spentBy === undefined && !(a.agentId === ask.agentId && a.service === ask.service && !!a.read === !!ask.read && (ask.read || a.requestId === ask.requestId)));
      current.permissionAsks = [...kept, ask].slice(-30);
    });
    return { ref, requestId: chosen.request.id, question };
  }

  /**
   * Gives the user's answer to what `member` waits on. A deny needs nothing. An allow needs `ref`, the recorded question for exactly that
   * request (or read group), and the user's own yes to a question that held it; the question is used up in one checked update, so a
   * second call, or a yes to anything else, allows nothing. A read group's allow answers every read of that service that waits and is
   * saved as the member's read grant for the service the question named (never for posting).
   */
  async answer(paseo: PaseoApi, team: Team, orchestratorAgentId: string, input: { member: string; answer: 'allow' | 'deny'; ref?: string; requestId?: string; message?: string }): Promise<{ answered: string[]; member: string; answer: string; granted?: string; signIn?: string }> {
    let chosen: PendingRequest;
    let group: PendingRequest[];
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
      group = ask.read ? waiting.filter(p => p.readService === ask.service) : [found];
      const { orchestrator } = team;
      const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
      const confirmation = await confirmedByUser(paseo, orchestratorAgentId, [ask.ref], boundary, undefined, team.permissionConfirmedBy, {
        tool: PERMISSION_TOOL,
        question: ask.question,
        ask: `Put the question from ${PERMISSION_TOOL} (member "${input.member}", no answer) to the user word for word, the ref and request id included, as a message of its own with nothing added before or after it; then end your turn. The yes counts only as the user's very next reply to that question, and only when it is a plain yes.`,
      });
      if (!confirmation.ok) throw new Error(`${confirmation.reason} Nothing was sent to ${input.member}.`);
      // The question and the yes are used up here, in one update that checks both are still unused (two calls on one yes allow once); a read grant, for the service the question named, is recorded in the same update.
      let spent = false;
      this.deps.store.update(team.id, current => {
        const recorded = (current.permissionAsks ?? []).find(a => a.ref === ask.ref);
        if (!recorded || recorded.spentBy !== undefined || current.permissionConfirmedBy === confirmation.anchor) { spent = true; return; }
        recorded.spentBy = confirmation.anchor;
        current.permissionConfirmedBy = confirmation.anchor;
        if (ask.read) applyGrant(current, chosen, ask.service!, confirmation.anchor);
      });
      if (spent) throw new Error(`That question or that yes was already used. Ask the user again. Nothing was sent to ${input.member}.`);
    } else {
      ({ chosen, group } = await this.choose(paseo, team, input));
    }
    const what = chosen.readService ? `read-only ${serviceName(chosen.readService)} access` : describeRequest(chosen.request);
    const api = this.deps.apiOf ? await this.deps.apiOf(paseo, chosen.serverId) : paseo;
    const ref = api.agents.ref(chosen.agentId);
    for (const p of group) {
      await ref.respondToPermission({ requestId: p.request.id, response: input.answer === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: input.message ?? 'The user said no.' } });
    }
    this.deps.released?.(team.id, input.member);
    const signedIn = input.answer === 'allow' && chosen.readService ? await this.deps.serviceStatus?.(chosen.readService, team.directory).catch(() => undefined) : undefined;
    this.deps.log?.(`${input.member}: ${what} ${input.answer === 'allow' ? 'allowed' : 'denied'} through the orchestrator, on the user's word`);
    return { answered: group.map(p => `${p.request.id}: ${describeRequest(p.request)}`), member: input.member, answer: input.answer, ...(input.answer === 'allow' && chosen.readService ? { granted: `read-only ${serviceName(chosen.readService)} access` } : {}), ...(signedIn && !signedIn.connected ? { signIn: `${serviceName(chosen.readService!)} is not signed in: call ${MCP_AUTH_TOOL} (service "${chosen.readService}"), give the user the link, and wait until it is connected.` } : {}) };
  }
}

/** What the user is asked: one row per member and service for the reads (with every request id of it), one row per other request. */
export function groupsOf(pending: PendingRequest[]): Array<{ member: string; requestId: string; asks: string; group?: string; requestIds?: string[] }> {
  const rows: Array<{ member: string; requestId: string; asks: string; group?: string; requestIds?: string[] }> = [];
  for (const p of pending) {
    const same = p.readService ? rows.find(r => r.member === p.label && r.group === `read-only ${serviceName(p.readService!)} access`) : undefined;
    if (same) { same.requestIds!.push(p.request.id); continue; }
    rows.push({ member: p.label, requestId: p.request.id, asks: describeRequest(p.request), ...(p.readService ? { group: `read-only ${serviceName(p.readService)} access`, requestIds: [p.request.id] } : {}) });
  }
  return rows;
}

export function permissionTool(store: TeamStore, approvals: Approvals, identity: Identity = new Identity({ store })) {
  return defineAgentTool({
    name: PERMISSION_TOOL,
    title: 'Permission requests of the team\'s members',
    description: 'Orchestrator only. Carries the user\'s yes or no to a member\'s waiting request, in three steps. (1) No input: lists what waits (one row per request, one per member and service for reads), read from Paseo now. (2) `member` (and `requestId` when it has several), no answer: records the question for that request or read group and returns it; put it to the user word for word, ref included, and end your turn. (3) After the user\'s own reply: `member`, `answer` "allow" with that `ref`, or "deny" (needs no ref and no yes). An allow is accepted only for a recorded question the user answered with a yes, once; the plugin checks the conversation itself. A read group\'s allow answers every read of that service that waits and is saved as the member\'s read-only grant.',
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
        const waiting = groupsOf(await approvals.pending(context.paseo, team));
        return { text: JSON.stringify({ ...(answered ? { answered } : {}), waiting }) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
