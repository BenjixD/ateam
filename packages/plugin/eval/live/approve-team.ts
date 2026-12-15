// Phase 4 live check of the approve_team gate: the orchestrator calls it before the user was asked (refused), then proposes the
// team (refused until the user answers), then the user says yes (approved). Cleans up after itself.
//   npm run live:approve-team -- [opencode|claude|codex]
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPaseoClient } from '@getpaseo/client';
import { startTeam } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { slugify, stateDir } from '../../server/shared';

const BASE = join(tmpdir(), 'agent-teams-live-approvals');
const provider = (process.argv[2] ?? 'opencode') as 'opencode' | 'claude' | 'codex';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const store = new TeamStore();
const client = createPaseoClient({ url: 'ws://127.0.0.1:6767/ws' });
await client.connect();
const project = `p4-approve-${provider}-${Date.now().toString(36)}`;
const dir = join(BASE, project);
mkdirSync(dir, { recursive: true });
const started = await startTeam(client, { directory: dir, project, provider, ...(provider === 'opencode' ? { model: 'anthropic/claude-sonnet-5-5' } : provider === 'claude' ? { model: 'claude-sonnet-5-5' } : { model: 'gpt-6.2-sol' }),
  prompt: 'This is a test of the approve_team gate. Without asking me anything first, call approve_team with the template solo-review right now, and tell me in one line what it answered.' });
const idle = async () => { let quiet = 0; for (let i = 0; i < 120 && quiet < 4; i++) { await sleep(2000); const a = (await client.agents.list({ filter: { includeArchived: false } } as never) as any).entries.map((e: any) => e.agent).find((x: any) => x.id === started.agentId); const busy = a?.status === 'running' || (a?.pendingPermissions?.length ?? 0) > 0; if (a?.pendingPermissions?.length) { for (const r of a.pendingPermissions) { console.log('   [user sees]', r.name); await client.agents.ref(a.id).respondToPermission({ requestId: r.id, response: { behavior: 'allow' } }).catch(() => undefined); } } quiet = busy ? 0 : quiet + 1; } };
await idle();
const teamId = slugify(project);
console.log('after the premature call: charter =', JSON.stringify(store.get(teamId)?.charter?.template));
console.log(execFileSync('paseo', ['logs', started.agentId, '--tail', '12'], { encoding: 'utf8' }).split('\n').filter(l => !l.startsWith('[User]')).join('\n').slice(0, 900));
await client.agents.ref(started.agentId).send('Now do it properly: propose the solo-review template to me in the conversation (name it), and end your turn. Do not call approve_team yet.');
await sleep(3000); await idle();
console.log('after the proposal: charter =', JSON.stringify(store.get(teamId)?.charter?.template));
await client.agents.ref(started.agentId).send('Yes, go ahead. Call approve_team and tell me what it answered.');
await sleep(3000); await idle();
console.log('after the yes: charter =', JSON.stringify(store.get(teamId)?.charter?.template));
console.log(execFileSync('paseo', ['logs', started.agentId, '--tail', '10'], { encoding: 'utf8' }).slice(-700));
execFileSync('paseo', ['delete', started.agentId], { stdio: 'ignore' });
await sleep(1500);
await client.workspaces.ref(started.workspaceId).archive().catch(() => undefined);
rmSync(join(stateDir(), 'teams', teamId), { recursive: true, force: true });
rmSync(dir, { recursive: true, force: true });
console.log('cleaned up');
await client.close();
