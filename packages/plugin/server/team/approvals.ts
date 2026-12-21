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
import { serviceName, serviceOf } from './grants';
import { describeRequest } from './permissions';
import { mcpIdentity, type PolicyProvider } from './policy';
import { baseProvider } from './providers';
import { PERMISSION_TOOL } from './prompt';
import type { TeamStore } from './store';

export interface PendingRequest {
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
  const member = team.members.find(m => m.label === pending.label);
  const identity = member ? mcpIdentity(pending.request, baseProvider(member.provider) as PolicyProvider) : undefined;
  return identity ? serviceOf(identity.server) : undefined;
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
        for (const request of ref.pendingPermissions ?? []) found.push({ ...agent, request: request as AgentPermissionRequest });
      } catch (error) {
        this.deps.log?.(`${team.name}/${agent.label}: could not read its pending requests: ${(error as Error).message}`);
      }
    }));
    return found.sort((a, b) => a.label.localeCompare(b.label));
  }

  /** What the sidebar shows under Needs you: one line per request that still waits, in the form of the `[permission]` notices (so a notice and its request are one line). */
  async needsYou(paseo: PaseoApi, team: Team): Promise<Array<{ member: string; text: string }>> {
    return (await this.pending(paseo, team)).map(p => ({ member: p.label, text: `${p.label}: ${describeRequest(p.request)}` }));
  }

  /**
   * Records the question for one waiting request and gives the text to put to the user. The yes that allows it must answer a question
   * holding this `ref` (unpredictable, made here), so a yes to anything else, or to another request, never allows it.
   */
  async ask(paseo: PaseoApi, team: Team, input: { member: string; requestId?: string }): Promise<{ ref: string; question: string; requestId: string }> {
    const { chosen } = await this.choose(paseo, team, input);
    const service = serviceAsked(team, chosen);
    const ref = randomBytes(4).toString('hex');
    const question = permissionQuestion({ member: chosen.label, requestId: chosen.request.id, service: service ? serviceName(service) : undefined, scope: 'this one request only', what: describeRequest(chosen.request), ref });
    const ask: PermissionAsk = { ref, label: chosen.label, agentId: chosen.agentId, requestId: chosen.request.id, ...(service ? { service } : {}), question, askedAt: new Date().toISOString() };
    this.deps.store.update(team.id, current => {
      const kept = (current.permissionAsks ?? []).filter(a => a.spentBy === undefined && !(a.agentId === ask.agentId && a.requestId === ask.requestId));
      current.permissionAsks = [...kept, ask].slice(-30);
    });
    return { ref, requestId: chosen.request.id, question };
  }

  private async choose(paseo: PaseoApi, team: Team, input: { member: string; requestId?: string }): Promise<{ chosen: PendingRequest; waiting: PendingRequest[] }> {
    const waiting = (await this.pending(paseo, team)).filter(p => p.label === input.member);
    if (waiting.length === 0) {
      throw new Error(`${input.member} has nothing pending: it may have been answered in Paseo or in its own pane, or it is not waiting on a permission request. Nothing was sent.`);
    }
    const chosen = input.requestId ? waiting.find(p => p.request.id === input.requestId) : waiting.length === 1 ? waiting[0] : undefined;
    if (!chosen) {
      throw new Error(input.requestId
        ? `${input.member} has no pending request ${input.requestId}. Pending: ${waiting.map(p => `${p.request.id} (${describeRequest(p.request)})`).join('; ')}.`
        : `${input.member} waits on ${waiting.length} requests: say which with requestId, one at a time. ${waiting.map(p => `${p.request.id}: ${describeRequest(p.request)}`).join('; ')}.`);
    }
    return { chosen, waiting };
  }

  /**
   * Gives the user's answer to the request `member` waits on. A deny needs nothing. An allow needs `ref`, the recorded question (`ask`)
   * for exactly that request, and the user's own yes to a question that held it; that question is used up in one checked update, so a
   * second call, or a yes to anything else, allows nothing.
   */
  async answer(paseo: PaseoApi, team: Team, orchestratorAgentId: string, input: { member: string; answer: 'allow' | 'deny'; ref?: string; requestId?: string; message?: string }): Promise<{ answered: string; member: string; answer: string }> {
    let chosen: PendingRequest;
    if (input.answer === 'allow') {
      if (!input.ref) throw new Error(`An allow needs the question the user answered: call ${PERMISSION_TOOL} with member "${input.member}" and no answer first, put its question to the user word for word, as a message of its own, and give its ref with their yes. Nothing was sent.`);
      const ask = (team.permissionAsks ?? []).find(a => a.ref === input.ref);
      const member = team.members.find(m => m.label === input.member);
      if (!ask || ask.label !== input.member || ask.agentId !== member?.agentId) throw new Error(`No question ${input.ref} was recorded for ${input.member}'s current agent. Ask again. Nothing was sent.`);
      if (ask.spentBy !== undefined) throw new Error(`The question ${input.ref} was already answered. Ask the user again. Nothing was sent to ${input.member}.`);
      if (input.requestId && input.requestId !== ask.requestId) throw new Error(`The question ${input.ref} is for request ${ask.requestId}, not ${input.requestId}. Nothing was sent.`);
      if (!ask.question) throw new Error(`The question ${input.ref} was recorded before the plugin kept its text, so no reply can be matched to it. Ask again (call ${PERMISSION_TOOL} with member "${input.member}" and no answer). Nothing was sent.`);
      const found = (await this.pending(paseo, team)).find(p => p.label === input.member && p.request.id === ask.requestId);
      if (!found) throw new Error(`${input.member} no longer waits on ${ask.requestId}: it was answered in Paseo or in its own pane. Nothing was sent.`);
      chosen = found;
      const { orchestrator } = team;
      const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
      const confirmation = await confirmedByUser(paseo, orchestratorAgentId, [ask.ref], boundary, undefined, team.permissionConfirmedBy, {
        tool: PERMISSION_TOOL,
        question: ask.question,
        ask: `Put the question from ${PERMISSION_TOOL} (member "${input.member}", no answer) to the user word for word, the ref and request id included, as a message of its own with nothing added before or after it; then end your turn. The yes counts only as the user's very next reply to that question, and only when it is a plain yes.`,
      });
      if (!confirmation.ok) throw new Error(`${confirmation.reason} Nothing was sent to ${input.member}.`);
      // The question and the yes are used up here, in one update that checks both are still unused: two calls on one yes allow once.
      let spent = false;
      this.deps.store.update(team.id, current => {
        const recorded = (current.permissionAsks ?? []).find(a => a.ref === ask.ref);
        if (!recorded || recorded.spentBy !== undefined || current.permissionConfirmedBy === confirmation.anchor) { spent = true; return; }
        recorded.spentBy = confirmation.anchor;
        current.permissionConfirmedBy = confirmation.anchor;
      });
      if (spent) throw new Error(`That question or that yes was already used. Ask the user again. Nothing was sent to ${input.member}.`);
    } else {
      ({ chosen } = await this.choose(paseo, team, input));
    }
    const api = this.deps.apiOf ? await this.deps.apiOf(paseo, chosen.serverId) : paseo;
    await api.agents.ref(chosen.agentId).respondToPermission({ requestId: chosen.request.id, response: input.answer === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: input.message ?? 'The user said no.' } });
    this.deps.log?.(`${input.member}: ${chosen.request.name} ${input.answer === 'allow' ? 'allowed' : 'denied'} through the orchestrator, on the user's word`);
    return { answered: `${chosen.request.id}: ${describeRequest(chosen.request)}`, member: input.member, answer: input.answer };
  }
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
        const waiting = (await approvals.pending(context.paseo, team)).map(p => ({ member: p.label, requestId: p.request.id, asks: describeRequest(p.request) }));
        return { text: JSON.stringify({ ...(answered ? { answered } : {}), waiting }) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
