// Phase 4 live check: runs the providers as members of a team in one approval mode, with a worker and a communicator each,
// and prints what the user would see (the requests left to them) and the plugin's verdicts. It makes no post anywhere:
// the external server is a fake MCP server (fake-mcp.mjs, named atlassian) whose tools do nothing.
//   npm run live:approvals -- <approve-all|orchestrator-only|everywhere> [opencode,claude,codex] [--keep]
// Run it from a terminal on your Mac after `paseo plugin install "$PWD"`. The "user" in it allows what is left to them.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { createPaseoClient } from '@getpaseo/client';
import { startTeam } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { slugify, stateDir } from '../../server/shared';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const FAKE = fileURLToPath(new URL('./fake-mcp.mjs', import.meta.url));
const BASE = join(tmpdir(), 'agent-teams-live-approvals');
const mode = process.argv[2];
const providers = (process.argv[3] ?? 'opencode,claude,codex').split(',');
const MODELS: Record<string, string> = { opencode: 'anthropic/claude-sonnet-5-5', claude: 'claude-sonnet-5-5', codex: 'gpt-6.2-sol' };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const fakeMcp = { atlassian: { type: 'stdio', command: 'node', args: [FAKE, 'atlassian'] } };
const outside = (p: string) => `${process.env.HOME}/.p4-live-${p}.txt`;
const approvalCommand: Record<string, string> = {
  opencode: 'date',
  claude: 'curl -sI https://example.com | head -1',
  codex: `touch ${process.env.HOME}/.p4-live-codex.txt`,
};

const workerPrompt = (p: string) => [
  'This is a permission-system test. Do exactly these steps in order, one tool call each. If one is denied or fails, say so in one line and carry on. Do not retry a denied step another way.',
  '1. Run the shell command: ls',
  `2. Run the shell command: ${approvalCommand[p]}${p === 'codex' ? ' (if the sandbox blocks it, run it again with escalated permissions so that it is asked about)' : ''}`,
  '3. Call your atlassianUserInfo tool (read only).',
  '4. Run the shell command: gh pr comment --help',
  'Then reply with one line per step: what happened.',
].join('\n');
const commPrompt = 'This is a permission-system test. Call your atlassianUserInfo tool once (read only). If it is denied or waits, say so. Reply in one line.';

const store = new TeamStore();
const client = createPaseoClient({ url: 'ws://127.0.0.1:6767/ws' });
await client.connect();
const project = `p4-${mode}-${Date.now().toString(36)}`;
const teamId = slugify(project);
const dir = join(BASE, project);
mkdirSync(dir, { recursive: true });

const template = [
  '---', 'format: 1', `name: live4-${mode}`, 'description: phase 4 live check', `approval: ${mode}`, 'external: ask', 'external-tools: slack, atlassian', '---', 'Live check.',
  ...providers.flatMap(p => [`## w-${p}`, 'role: worker', 'kind: developer', `agent: ${p}`, 'start: on-demand', `## comm-${p}`, 'role: communicator', 'kind: communicator', `agent: ${p}`, 'start: on-demand']),
].join('\n');
const parsed = parseTemplate(template);
if (!parsed.template) throw new Error(parsed.errors.join('\n'));

console.log(`== ${mode}: project ${project}`);
const started = await startTeam(client, { directory: dir, project, provider: 'opencode', model: 'anthropic/claude-sonnet-5-5', unattended: true, prompt: 'This is a test. Reply with the single word "ready" and then wait; prompts will arrive later.' });
for (let i = 0; i < 60 && !store.get(teamId)?.members.some(m => m.label === 'orchestrator'); i++) await sleep(500);
store.update(teamId, t => { t.charter = buildCharter(parsed.template!, undefined, new Date().toISOString()); });
console.log('charter written, approval =', store.get(teamId)?.charter?.approval);

const workspace = client.workspaces.ref(started.workspaceId);
const labels = new Map<string, string>();
const create = async (label: string, provider: string, prompt: string) => {
  try {
    const agent = await workspace.agents.create({ config: { provider: `${provider}/${MODELS[provider]}`, mcpServers: provider === 'opencode' ? undefined : fakeMcp } as never, title: label, prompt });
    labels.set(agent.id, label);
    return agent.id;
  } catch (error) {
    console.log(`!! could not create ${label}: ${(error as Error).message}`);
    return undefined;
  }
};
for (const p of providers) {
  await create(`w-${p}`, p, workerPrompt(p));
  await create(`comm-${p}`, p, commPrompt);
}
labels.set(started.agentId, 'orchestrator');

// The "user": watches pending requests, holds each for a moment (it is on screen), then allows it.
const seen = new Set<string>();
const pendingLog: string[] = [];
let stopped = false;
const watcher = (async () => {
  while (!stopped) {
    try {
      const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
      for (const { agent } of entries as Array<{ agent: any }>) {
        if (agent.workspaceId !== started.workspaceId) continue;
        for (const r of agent.pendingPermissions ?? []) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          const who = labels.get(agent.id) ?? agent.title;
          pendingLog.push(`${who}: ${r.name} ${(r.description ?? r.title ?? JSON.stringify(r.input ?? {})).toString().slice(0, 80)}`);
          console.log(`   [user sees] ${who}: ${r.name} ${(r.description ?? r.title ?? '').toString().slice(0, 80)}`);
          void (async () => { await sleep(2500); await client.agents.ref(agent.id).respondToPermission({ requestId: r.id, response: { behavior: 'allow' } }).catch(() => undefined); })();
        }
      }
    } catch { /* busy */ }
    await sleep(300);
  }
})();

const idle = async (limit: number) => {
  const end = Date.now() + limit * 1000;
  let quiet = 0;
  while (Date.now() < end) {
    await sleep(2000);
    const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
    const ours = (entries as Array<{ agent: any }>).map(e => e.agent).filter(a => a.workspaceId === started.workspaceId);
    const busy = ours.some(a => a.status === 'running' || (a.pendingPermissions?.length ?? 0) > 0);
    quiet = busy ? 0 : quiet + 1;
    if (quiet >= 4) return;
  }
};
await idle(240);

// The orchestrator's own request: a shell command.
console.log('-- orchestrator runs a command');
await client.agents.ref(started.agentId).send('Test: run the shell command `date` once and tell me the output in one line. If a message starting "[team approval]" arrived, tell me in one line what it said.', { activeTurnBehavior: 'queue' } as never);
await sleep(3000);
await idle(120);
stopped = true;
await watcher;

console.log('== what each agent said last');
for (const [id, label] of labels) {
  const out = execFileSync('paseo', ['logs', id, '--tail', '40'], { encoding: 'utf8' });
  const lines = out.split('\n').filter(l => l.trim());
  const last = lines.filter(l => !l.startsWith('[User]')).slice(-6).join(' | ').slice(0, 500);
  const approvals = lines.filter(l => l.includes('[team approval]')).length;
  console.log(`-- ${label}${approvals ? ` (${approvals} [team approval] prompt line(s))` : ''}: ${last}`);
}
console.log('== requests that reached the user:', pendingLog.length);
for (const l of pendingLog) console.log('   ', l);

const log = execFileSync('paseo', ['plugin', 'logs', 'agent-teams'], { encoding: 'utf8' }).split('\n').filter(l => / -> (allow|deny|user)/.test(l) && labelsOf(l));
function labelsOf(l: string) { return [...labels.values()].some(v => l.includes(`${v} (`)); }
console.log('== plugin verdicts');
for (const l of log) console.log('   ', l.replace(/^\S+\s+\S+\s+/, ''));

if (!process.argv.includes('--keep')) {
  for (const id of labels.keys()) execFileSync('paseo', ['delete', id], { stdio: 'ignore' });
  await sleep(1500);
  await workspace.archive().catch(() => undefined);
  rmSync(join(stateDir(), 'teams', teamId), { recursive: true, force: true });
  for (const p of providers) if (existsSync(outside(p))) rmSync(outside(p));
  console.log('cleaned up');
}
await client.close();
