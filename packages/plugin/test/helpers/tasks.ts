import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentToolContext, AgentToolDefinition } from '@getpaseo/plugin/server';
import type { Charter, CharterMember, RosterMember, Team } from '../../server/projects';
import { TaskService, type TaskServiceDeps, TaskStore } from '../../server/tasks';
import { taskTools } from '../../server/team/taskTools';
import { TeamStore } from '../../server/team/store';
import { fakePaseo, hookAgent, type FakePaseo } from './fakes';

export const PROJECT = 'Guess';

export const member = (id: string, extra: Partial<CharterMember> = {}): CharterMember => ({
  id, role: `${id} role`, worktree: false, checks: [], start: 'now', state: 'active', ...extra,
});

export const roster = (label: string, provider = 'opencode'): RosterMember => ({
  label, serverId: 'srv_1', agentId: `a-${label}`, provider, addedAt: 'now',
});

export function charter(members: CharterMember[]): Charter {
  return { template: 't', approval: 'orchestrator-only', retire: 'never' as never, external: 'ask', externalTools: [], externalRead: [], members };
}

export interface Harness {
  root: string;
  store: TeamStore;
  paseo: FakePaseo;
  service: TaskService;
  /** Runs a tool as the member `label`. */
  call(label: string, tool: string, input?: Record<string, unknown>): Promise<{ isError?: boolean; text?: string; json: any }>;
  team(): Team;
  cleanup(): void;
}

/** A team "Guess" with an orchestrator, `labels` as members and the given charter (none: no link rules). */
export function harness(labels: string[], members?: CharterMember[], options: { sleep?: (ms: number) => Promise<void>; pollMs?: number; service?: Partial<TaskServiceDeps> } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'agent-teams-tasks-'));
  const store = new TeamStore(join(root, 'teams'));
  const team: Team = {
    id: 'guess', name: PROJECT, workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: 'now',
    members: [roster('orchestrator'), ...labels.map(label => roster(label))],
    ...(members ? { charter: charter(members) } : {}),
  };
  store.save(team);
  const paseo = fakePaseo('srv_1');
  const service = new TaskService({ store: new TaskStore(id => store.folder(id)), teams: store, pollMs: options.pollMs ?? 5, ...(options.sleep ? { sleep: options.sleep } : {}), ...options.service });
  const tools = new Map<string, AgentToolDefinition>(taskTools(service).map(tool => [tool.name, tool]));
  return {
    root, store, paseo, service,
    async call(label, tool, input = {}) {
      const definition = tools.get(tool);
      if (!definition) throw new Error(`no tool ${tool}`);
      const agent = hookAgent({ id: `a-${label}`, metadata: { team: { project: PROJECT, label } } });
      const context: AgentToolContext = { agent, paseo: paseo.api, signal: new AbortController().signal };
      const result = await definition.execute(definition.input.parse(input), context);
      let json: any;
      try { json = result.text ? JSON.parse(result.text) : undefined; } catch { json = undefined; }
      return { ...result, json };
    },
    team: () => store.get('guess')!,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
