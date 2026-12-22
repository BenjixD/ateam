import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { ApprovalMode } from '../../server/model';
import { PermissionPolicy } from '../../server/team/permissions';
import { isReadOnlyShell } from '../../server/team/shellCommands';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

// G19 C5 part 3: starting a team reads the templates, and that read is not put to the user.
let h: Harness;
let base = '';
afterEach(() => {
  h?.cleanup();
  if (base) rmSync(base, { recursive: true, force: true });
  base = '';
});

describe('the orchestrator\'s safe list has the template reads', () => {
  test.each([
    'agent-teams templates show full-team', 'agent-teams templates list', 'agent-teams templates show full-team --templates /Users/me/.config/agent-teams/templates',
    'agent-teams templates list --templates /tmp/t', 'ateam templates show full-team', 'ateam templates list', 'ateam templates show full-team --templates /Users/me/.config/agent-teams/templates',
    'ateam templates list --templates /tmp/t',
  ])('%s only reads', command => expect(isReadOnlyShell(command)).toBe(true));

  test.each([
    'agent-teams templates copy full-team', 'agent-teams templates copy full-team --to /tmp/x', 'agent-teams templates show', 'agent-teams templates show a b', 'agent-teams templates list x',
    'agent-teams templates show a --force', 'agent-teams templates show a --templates', 'agent-teams templates show a --templates --to', 'agent-teams templates show --templates /t a',
    'agent-teams templates show a --templates=/t', 'agent-teams templates show a --templates /t --to /x', 'agent-teams team start', 'agent-teams team end', 'agent-teams models list',
    'agent-teams templates show a; rm x', 'agent-teams templates show $(x)', 'agent-teams templates show a | sh', 'agent-teams templates show a > /x', 'agent-teams templates', 'agent-teams',
    'ateam templates copy full-team', 'ateam templates copy full-team --to /tmp/x', 'ateam templates show', 'ateam templates show a --force', 'ateam templates show a --templates=/t', 'ateam team start',
    'ateam models list', 'ateam templates show a; rm x', 'ateam templates show a | sh', 'ateam templates show $(x)', 'ateam templates', 'ateam',
  ])('%s is not on the list', command => expect(isReadOnlyShell(command)).toBe(false));
});

describe('external_directory for the templates folder', () => {
  const asks = async (approval: ApprovalMode, label: string, provider: string, paths: string[], templates: () => Promise<string>) => {
    const members = [member('coder-1')];
    h = harness(['coder-1'], members);
    h.store.update('guess', team => { team.charter = { ...charter(members), approval }; });
    const policy = new PermissionPolicy({ store: h.store, templatesDir: templates });
    const agent = hookAgent({ id: `a-${label}`, provider, metadata: { team: { id: 'Guess', label } } });
    return policy.onPermission(h.paseo.api, agent, { id: 'r1', provider, name: 'external_directory', kind: 'tool', input: { patterns: paths.map(p => `${p}/*`) }, description: `Scope: ${paths.join(', ')}` } as never);
  };
  const folders = () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-templates-')));
    const templates = join(base, 'templates');
    mkdirSync(join(templates, 'drafts'), { recursive: true });
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(base, 'elsewhere'), join(templates, 'link'));
    return { templates, elsewhere: join(base, 'elsewhere') };
  };

  test.each<ApprovalMode>(['autopilot', 'supervised', 'manual'])('the orchestrator reads it and what is under it without being asked (%s)', async approval => {
    const { templates } = folders();
    const verdict = await asks(approval, 'orchestrator', 'opencode', [templates], async () => templates);
    expect(verdict?.action).toBe('allow');
    if (approval !== 'autopilot') expect(verdict?.reason).toBe('external_directory inside the team templates folder');
    expect((await asks(approval, 'orchestrator', 'opencode', [join(templates, 'drafts')], async () => templates))?.action).toBe('allow');
  });

  test('a folder beside it, a link out of it, a missing templates folder and a failing lookup are still asked', async () => {
    const { templates, elsewhere } = folders();
    expect((await asks('manual', 'orchestrator', 'opencode', [elsewhere], async () => templates))?.action).toBe('user');
    expect((await asks('manual', 'orchestrator', 'opencode', [join(templates, 'link')], async () => templates))?.action).toBe('user');
    expect((await asks('manual', 'orchestrator', 'opencode', [templates, elsewhere], async () => templates))?.action).toBe('user');
    expect((await asks('manual', 'orchestrator', 'opencode', [templates], async () => { throw new Error('no settings'); }))?.action).toBe('user');
  });

  test('only the directory boundary is lifted: an edit inside the folder, and a shell that removes there, are still asked', async () => {
    const { templates } = folders();
    for (const name of ['edit', 'shell']) {
      const members = [member('coder-1')];
      h = harness(['coder-1'], members);
      h.store.update('guess', team => { team.charter = { ...charter(members), approval: 'supervised' }; });
      const policy = new PermissionPolicy({ store: h.store, templatesDir: async () => templates });
      const agent = hookAgent({ id: 'a-orchestrator', provider: 'opencode', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
      const request = { id: 'r1', provider: 'opencode', name, kind: 'tool', input: { command: `rm ${templates}/x.md`, filePath: `${templates}/x.md`, patterns: [`${templates}/*`], metadata: { filepath: `${templates}/x.md` } } } as never;
      expect((await policy.onPermission(h.paseo.api, agent, request))?.action, name).toBe('user');
      h.cleanup();
    }
  });

  test('a member is not given it: its own boundary rules stay as they were', async () => {
    const { templates } = folders();
    const verdict = await asks('manual', 'coder-1', 'opencode', [templates], async () => templates);
    expect(verdict?.action).toBe('user');
    expect(verdict?.reason).not.toMatch(/templates folder/);
  });
});
