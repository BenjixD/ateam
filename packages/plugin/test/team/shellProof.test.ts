import { afterEach, describe, expect, test } from 'vitest';
import { PermissionPolicy } from '../../server/team/permissions';
import { withProvenCommand } from '../../server/team/shellProof';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

// G19 C5 part 3 on a live opencode: a shell request has no command, so the command is read from the agent's running call.
let h: Harness;
afterEach(() => h?.cleanup());

const call = (command: string, status = 'running', callId = 'c1') => ({ type: 'tool_call', name: 'shell', status, callId, detail: { type: 'shell', command } });
const ASK = (description: string) => ({ id: 'r1', provider: 'opencode', name: 'shell', kind: 'tool', description, actions: [] }) as never;

function setup(timeline: object[], approval: 'autopilot' | 'supervised' | 'manual' = 'supervised') {
  const members = [member('coder-1')];
  h = harness(['coder-1'], members);
  h.store.update('guess', team => { team.charter = { ...charter(members), approval }; });
  const agent = h.paseo.addAgent('a-orchestrator');
  (agent.timeline as object[]).push(...timeline);
  const policy = new PermissionPolicy({ store: h.store });
  return { agent, ask: (label: string, description: string, provider = 'opencode') => policy.onPermission(h.paseo.api, hookAgent({ id: label === 'orchestrator' ? 'a-orchestrator' : `a-${label}`, provider, metadata: { team: { id: 'Guess', label } } }), { ...(ASK(description) as object), provider } as never) };
}

describe('the command of an opencode shell request, read from the call that is running', () => {
  test('the one running call that runs the described safe command: the orchestrator is not asked, in every mode', async () => {
    for (const approval of ['autopilot', 'supervised', 'manual'] as const) {
      const { ask } = setup([{ type: 'user_message', text: 'go' }, call('agent-teams templates show g17-e1 --templates /t/templates')], approval);
      expect((await ask('orchestrator', 'agent-teams templates show g17-e1 --templates /t/templates'))?.action, approval).toBe('allow');
      h.cleanup();
    }
  });

  test.each([
    ['the timeline has no running call (the call is not there yet, or it is done)', [call('git rev-parse HEAD', 'completed')], 'git rev-parse HEAD'],
    ['there is no call at all', [{ type: 'user_message', text: 'go' }], 'git rev-parse HEAD'],
    ['the running call runs something else than the description says', [call('rm -rf x')], 'git rev-parse HEAD'],
    ['the running call is a different safe command (the description is not what runs)', [call('git branch --show-current')], 'git rev-parse HEAD'],
    ['the running call is a chain that begins with the described command', [call('git rev-parse HEAD && touch foo')], 'git rev-parse HEAD'],
    ['two calls are running', [call('git rev-parse HEAD', 'running', 'c1'), call('rm -rf x', 'running', 'c2')], 'git rev-parse HEAD'],
    ['the description is not a safe command, whatever runs', [call('rm -rf x')], 'rm -rf x'],
    ['the description is a chain\'s patterns joined on one line, and the running call is the chain', [call('git rev-parse HEAD && touch foo')], 'git rev-parse HEAD, touch foo'],
  ])('is asked when %s', async (_why, timeline, description) => {
    const { ask } = setup(timeline);
    expect((await ask('orchestrator', description))?.action).toBe('user');
  });

  test('another pending permission of the agent leaves the request asked; its own entry in the pending list does not', async () => {
    const { agent } = setup([call('git rev-parse HEAD')]);
    const request = ASK('git rev-parse HEAD');
    agent.pendingPermissions.push({ id: 'r1', name: 'shell' });
    expect(((await withProvenCommand(h.paseo.api, agent.id, request)) as { detail?: { command?: string } }).detail?.command).toBe('git rev-parse HEAD');
    agent.pendingPermissions.push({ id: 'r2', name: 'shell' });
    expect(await withProvenCommand(h.paseo.api, agent.id, request)).toBe(request);
  });

  test('a timeline that cannot be read, or is read too slowly, is asked', async () => {
    const { agent } = setup([call('git rev-parse HEAD')]);
    const hang = { agents: { ref: () => ({ timeline: { refetch: () => new Promise(() => undefined) } }) } } as never;
    const broken = { agents: { ref: () => ({ timeline: { refetch: async () => { throw new Error('gone'); } } }) } } as never;
    const request = ASK('git rev-parse HEAD');
    expect(await withProvenCommand(hang, agent.id, request, 20)).toBe(request);
    expect(await withProvenCommand(broken, agent.id, request, 20)).toBe(request);
  });

  test('a request that carries its own command, and one that is not a shell request, are returned as they came', async () => {
    const { agent } = setup([call('git rev-parse HEAD')]);
    const request = { id: 'r1', provider: 'opencode', name: 'shell', kind: 'tool', description: 'git rev-parse HEAD', input: { command: 'git rev-parse HEAD' } } as never;
    expect(await withProvenCommand(h.paseo.api, agent.id, request)).toBe(request);
    const edit = { id: 'r1', provider: 'opencode', name: 'edit', kind: 'tool', description: 'git rev-parse HEAD' } as never;
    expect(await withProvenCommand(h.paseo.api, agent.id, edit)).toBe(edit);
  });
});
