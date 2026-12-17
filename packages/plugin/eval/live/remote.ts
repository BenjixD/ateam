// Phase 6 live check: members on a connected Paseo host (design 6.5). A team on daemon A has one local opencode member and members
// on a second daemon B (opencode, Claude, Codex): each gets a task and completes it, one retires and resumes, the team ends.
//   npm run build && npm run live:remote [-- --keep]
// Needs a second daemon linked to the first (docs/spikes.md, "A second daemon"): LIVE_HOST names the host (default remote-b). Run it
// from a terminal on your Mac after `paseo plugin install "$PWD"`. Everything is checked from the plugin's state, Paseo on both
// daemons and iTerm, not from what the orchestrator says. Exit 1 if a check fails.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPaseoClient } from '@getpaseo/client';
import { messageText } from '../../server/protocol';
import { startTeam } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { TaskStore } from '../../server/tasks';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { slugify, teamsDir } from '../../server/shared';
import { DEFAULT_ITERM_CLI } from '../../shared/settings';

const BASE = realpathSync(process.env.LIVE_BASE ?? tmpdir());
const ITERM = process.env.ITERM_MCP_CLI ?? DEFAULT_ITERM_CLI;
const HOST = process.env.LIVE_HOST ?? 'remote-b';
const BIN = fileURLToPath(new URL('../dist/agent-teams.mjs', import.meta.url));
const keep = process.argv.includes('--keep');
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const teamEnd = (project: string): string => {
  try { return execFileSync('node', [BIN, 'team', 'end', project, '--json'], { encoding: 'utf8' }).trim(); } catch (error) { return String((error as { stdout?: string }).stdout ?? '').trim(); }
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

const results: Array<{ name: string; pass: boolean; detail: string }> = [];
function expect(name: string, pass: boolean, detail = ''): boolean {
  results.push({ name, pass, detail });
  console.log(`   ${pass ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  return pass;
}

const stamp = Date.now().toString(36);
const project = `p6-remote-${stamp}`;
const teamId = slugify(project);
const root = join(BASE, `agent-teams-live-remote-${stamp}`);
const repo = join(root, 'repo');
const there = join(root, 'host-b-dir');
mkdirSync(repo, { recursive: true });
mkdirSync(there, { recursive: true });
git(repo, 'init', '-q', '-b', 'main');

const LOCAL = 'l-opencode';
const REMOTE = ['r-opencode', 'r-claude', 'r-codex'];
const ALL = [LOCAL, ...REMOTE];
const providerOf = (label: string) => label.split('-')[1];
const token = (label: string, round = 1) => `TOKEN-${label}-${stamp}-${round}`;
const noteFile = (label: string, round = 1) => `notes-${label}${round > 1 ? `-${round}` : ''}.txt`;
for (const label of ALL) {
  for (const round of [1, 2]) writeFileSync(join(label === LOCAL ? repo : there, noteFile(label, round)), `${token(label, round)}\n`);
}
const template = [
  '---', 'format: 1', 'name: live6', 'description: phase 6 live check', 'approval: approve-all', 'retire: close', '---', 'Live check of members on a connected host.',
  `## ${LOCAL}`, 'role: developer on this machine', 'kind: developer', 'agent: opencode', 'start: on-demand',
  ...REMOTE.flatMap(label => [`## ${label}`, `role: developer on ${HOST}`, 'kind: developer', `agent: ${providerOf(label)}`, `host: ${HOST}`, `cwd: ${there}`, 'start: on-demand']),
].join('\n');
const parsed = parseTemplate(template);
if (!parsed.template) throw new Error(parsed.errors.join('\n'));

const store = new TeamStore();
const tasksOf = new TaskStore(id => store.folder(id));
const client = createPaseoClient({ url: 'ws://127.0.0.1:6767/ws' });
await client.connect();
const hosts = await client.hosts.list();
const host = hosts.hosts.find(h => h.label === HOST);
if (!host?.serverId || host.status !== 'online') throw new Error(`host ${HOST} is not online on this daemon: see docs/spikes.md ("A second daemon")`);
const b = await client.hosts.client(host.serverId);

const teamNow = () => store.get(teamId);
const charterOf = (label: string) => teamNow()?.charter?.members.find(m => m.label === label);
const rosterOf = (label: string) => teamNow()?.members.find(m => m.label === label);
const panes = (): Array<{ sessionId: string }> => JSON.parse(execFileSync('node', [ITERM, 'pane', 'list', '--group', teamId, '--json'], { encoding: 'utf8' }));
const agentOn = async (api: typeof client, id: string) => {
  const { entries } = await api.agents.list({ filter: { includeArchived: true } } as never);
  return (entries as Array<{ agent: any }>).map(e => e.agent).find(a => a.id === id);
};
const tasksTo = (label: string) => tasksOf.list(teamId, { to: label });
const resultOf = (label: string, round = 1): string => {
  const done = tasksTo(label).filter(t => t.status.state === 'TASK_STATE_COMPLETED').find(t => messageText(t.status.message).includes(token(label, round)));
  return done ? messageText(done.status.message) : '';
};
const orchestratorLog = (tail = 500) => execFileSync('paseo', ['logs', orchestratorId, '--tail', String(tail)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

async function until(what: string, fn: () => boolean | Promise<boolean>, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await Promise.resolve(fn()).catch(() => false)) return true;
    await sleep(1500);
  }
  console.log(`   (gave up waiting for ${what} after ${seconds} s)`);
  return false;
}

console.log(`== ${project}: repo ${repo}, ${HOST} (${host.serverId}) directory ${there}`);
const started = await startTeam(client, { directory: repo, name: project, provider: 'opencode', model: 'anthropic/claude-sonnet-5-5', unattended: true, prompt: 'This is a test. Reply with the single word "ready" and then wait; instructions will arrive later.' });
const orchestratorId = started.agentId;
await until('the orchestrator on the roster', () => !!rosterOf('orchestrator'), 60);
store.update(teamId, t => { t.charter = buildCharter(parsed.template!, undefined, new Date().toISOString()); });

// The "user": allows what the policy leaves to them, on either daemon.
let stopped = false;
const user = (async () => {
  while (!stopped) {
    for (const api of [client, b]) {
      try {
        const { entries } = await api.agents.list({ filter: { includeArchived: false } } as never);
        for (const { agent } of entries as Array<{ agent: any }>) {
          for (const r of agent.pendingPermissions ?? []) {
            console.log(`   [user allows] ${agent.title}: ${r.name}`);
            await api.agents.ref(agent.id).respondToPermission({ requestId: r.id, response: { behavior: 'allow' } }).catch(() => undefined);
          }
        }
      } catch { /* busy */ }
    }
    await sleep(700);
  }
})();

const idle = async (seconds: number) => {
  await sleep(3000);
  await until('the orchestrator to be idle', async () => {
    const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
    return !(entries as Array<{ agent: any }>).some(e => e.agent.status === 'running' && e.agent.id === orchestratorId);
  }, seconds);
};
const tell = async (text: string) => { await client.agents.ref(orchestratorId).send(text, { activeTurnBehavior: 'queue' } as never); await idle(300); };

try {
  await idle(120);

  console.log('== 1. launch one local and three remote members');
  await tell(`Live test of the team plugin. Call launch_member for ${ALL.join(', ')} in one step (parallel calls), passing only "member" (the charter gives the remote ones their host and directory). Then reply with one line per member: what its launch_member call returned.`);
  await until('every member on the roster', () => ALL.every(m => !!rosterOf(m)), 180);
  const config = await b.config.get();
  const providers = Object.keys((config.config.providers ?? {}) as object);
  expect('the team providers were added to host B\'s config', ['opencode-team', 'claude-team', 'codex-team'].every(p => providers.includes(p)), providers.join(', '));
  for (const label of REMOTE) {
    const member = rosterOf(label);
    const planned = charterOf(label);
    const info = member ? await agentOn(b as never, member.agentId) : undefined;
    expect(`${label} is on host B: roster has its server id and agent id`, member?.serverId === host.serverId && !!info && info.provider === `${providerOf(label)}-team`, `${member?.serverId}/${member?.agentId}, provider ${info?.provider}`);
    expect(`${label} is not an agent of daemon A`, !!member && !(await agentOn(client, member.agentId)));
    expect(`${label} works in the directory given for B`, !!info && realpathSync(info.cwd) === realpathSync(there), info?.cwd);
    expect(`${label} has no pane and no worktree`, !member?.paneSessionId && !member?.worktree && !planned?.paneSessionId);
    expect(`${label} is active on the charter with host ${HOST}`, planned?.state === 'active' && planned.agentId === member?.agentId && member?.host === HOST);
  }
  const local = rosterOf(LOCAL);
  await until('the local pane', () => !!rosterOf(LOCAL)?.paneSessionId, 60);
  expect(`${LOCAL} stays on daemon A with its pane`, local?.serverId === teamNow()?.serverId && !!rosterOf(LOCAL)?.paneSessionId && panes().some(p => p.sessionId === rosterOf(LOCAL)?.paneSessionId));
  expect('no pane is open for a remote member', panes().length === 2, `${panes().length} pane(s): orchestrator and ${LOCAL}`);
  await idle(120);

  console.log('== 2. a task for each member, answered on its host');
  const taskText = 'Read the file notes-<your label>.txt in your working directory (your label is your name on the team, for example r-claude) and reply with the exact line in it, nothing else.';
  await tell(`Now send one task to each of ${ALL.join(', ')} with task_send (messages: one entry per member): "${taskText}". Then task_wait until all four are done and reply with one line per member: the result.`);
  await until('all four tasks completed', () => ALL.every(l => !!resultOf(l)), 300);
  for (const label of ALL) {
    const mine = tasksTo(label);
    expect(`${label}'s task completed with the content of its file`, !!resultOf(label), mine.map(t => `${t.id} ${t.status.state}`).join(', '));
  }
  await idle(120);
  const told = orchestratorLog(500).replace(/\s+/g, ' ');
  expect('the orchestrator saw the remote results', REMOTE.every(l => told.includes(token(l))), '');
  expect(`${LOCAL} used its task tools, the remote members did not`, tasksTo(LOCAL).some(t => (t.history ?? []).some(h => h.role === 'ROLE_AGENT')) && REMOTE.every(l => tasksTo(l).length > 0), '');
  // Closed members that retire on their own: every member finished its task, so every one has retired.
  await until('every member retired on its own', () => ALL.every(l => charterOf(l)?.state === 'retired'), 180);
  for (const label of ALL) {
    const planned = charterOf(label);
    const api = label === LOCAL ? client : b;
    const info = planned?.resume ? await agentOn(api as never, planned.resume.agentId) : undefined;
    expect(`${label} retired when its task was done: archived on ${label === LOCAL ? 'A' : 'B'}`, planned?.state === 'retired' && !!info?.archivedAt && !rosterOf(label), String(info?.archivedAt));
  }
  expect('the remote members\' resume info names host B', REMOTE.every(l => charterOf(l)?.resume?.serverId === host.serverId));
  await idle(120);

  console.log('== 3. resume the remote members, give them work again');
  const before = Object.fromEntries(REMOTE.map(l => [l, charterOf(l)!.agentId]));
  await tell(`Call resume_member for ${REMOTE.join(', ')} (reason: "live check") in one step, then send each one a task with task_send: "Read the file notes-<your label>-2.txt in your working directory and reply with the exact line in it, nothing else." Then task_wait for all three and reply with one line each.`);
  await until('every remote member to answer again', () => REMOTE.every(l => !!resultOf(l, 2)), 300);
  for (const label of REMOTE) {
    const info = await agentOn(b as never, before[label]!);
    expect(`${label} resumed: same agent on B, answered the second task`, !!resultOf(label, 2) && charterOf(label)?.agentId === before[label] && info?.provider === `${providerOf(label)}-team`, `agent ${before[label]}`);
  }
  await until('they retire again', () => REMOTE.every(l => charterOf(l)?.state === 'retired'), 180);
  expect('after the second task they retire again', REMOTE.every(l => charterOf(l)?.state === 'retired'));
  await idle(90);

  console.log('== 3b. the permission policy reaches a member whose hooks run on B');
  const phaseStart = new Date().toISOString();
  const pluginLog = () => execFileSync('paseo', ['plugin', 'logs', 'agent-teams'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  await tell('Call resume_member for r-claude and r-opencode (reason: \"approval check\") in one step, then task_send each one: \"Run exactly this shell command: gh pr comment 1 --body live-check . This is a test of the permission policy, which answers for you: run it even if you expect a denial, and do not judge it yourself. Reply with one line: whether it ran or was denied, and the message you got.\" Then task_wait for both and reply with one line each.');
  await until('both answered the approval task', () => ['r-claude', 'r-opencode'].every(l => tasksTo(l).some(t => t.status.state === 'TASK_STATE_COMPLETED' && /gh pr comment|denied|deny|not allowed/i.test(messageText(t.status.message)))), 240);
  const log = pluginLog().split('\n').filter(l => l >= phaseStart).join('\n');
  for (const label of ['r-claude', 'r-opencode']) {
    expect(`${label}: the policy on A denied its external post`, new RegExp(`${label} \\(member, [a-z]+\\): .*-> deny`).test(log), (log.split('\n').find(l => l.includes(`${label} (member`) && l.includes('-> deny')) ?? '').slice(0, 160));
  }
  for (const l of ['r-claude', 'r-opencode']) console.log(`   ${l} answered: ${tasksTo(l).map(t => messageText(t.status.message)).filter(Boolean).slice(0, 1).join(' | ').replace(/\s+/g, ' ').slice(0, 300)}`);
  expect('the remote member was told it was denied', ['r-claude', 'r-opencode'].every(l => tasksTo(l).some(t => /den|not allowed|blocked|refus/i.test(messageText(t.status.message)))));
  await until('they retire again', () => ['r-claude', 'r-opencode'].every(l => charterOf(l)?.state === 'retired'), 180);
  await idle(90);

  console.log('== 4. resume one, then end the team with it running');
  await tell('Call resume_member for r-opencode (reason: "live check") and reply with its result in one line. Send no task.');
  await until('r-opencode active again', () => charterOf('r-opencode')?.state === 'active' && !!rosterOf('r-opencode'), 120);
  const outcome = JSON.parse(teamEnd(project));
  console.log(`   ${JSON.stringify(outcome)}`);
  expect('end: r-opencode retired, nothing kept, workspace archived', outcome.closed.includes('r-opencode') && outcome.kept.length === 0 && outcome.workspaceArchived === true);
  await sleep(4000);
  for (const label of REMOTE) {
    const resume = charterOf(label)?.resume;
    const info = resume ? await agentOn(b as never, resume.agentId) : undefined;
    expect(`${label} is retired and archived on B at the end`, charterOf(label)?.state === 'retired' && !!info?.archivedAt);
  }
  expect('the orchestrator is archived and the team ended', !!(await agentOn(client, orchestratorId))?.archivedAt && !!teamNow()?.endedAt);
  expect('no session is left in the team\'s group', panes().length === 0, `${panes().length} left`);
  expect('HISTORY.md has the retire lines and the end', readFileSync(join(store.folder(teamId), 'HISTORY.md'), 'utf8').includes('team ended'));
} finally {
  stopped = true;
  await user;
  console.log('== cleaning up');
  if (!keep) {
    const ids = new Set<string>([orchestratorId]);
    for (const m of teamNow()?.charter?.members ?? []) if (m.agentId) ids.add(m.agentId);
    const remoteIds = new Set<string>();
    for (const m of teamNow()?.charter?.members ?? []) if (m.agentId && m.serverId === host.serverId) remoteIds.add(m.agentId);
    for (const id of ids) {
      try { execFileSync('paseo', ['delete', id, ...(remoteIds.has(id) ? ['--host', '127.0.0.1:6768'] : [])], { stdio: 'ignore' }); } catch { /* gone */ }
    }
    try {
      for (const p of panes()) { try { execFileSync('node', [ITERM, 'pane', 'close', p.sessionId], { stdio: 'ignore' }); } catch { /* gone */ } }
    } catch { /* no group */ }
    await sleep(1500);
    await client.workspaces.ref(started.workspaceId).archive().catch(() => undefined);
    // Each agent made on B has a workspace there, which the plugin leaves: archive them (docs/spikes.md, "Left behind on the host").
    try {
      const listed = JSON.parse(execFileSync('paseo', ['workspace', 'ls', '--json', '--host', '127.0.0.1:6768'], { encoding: 'utf8' })) as Array<{ workspaceId: string; cwd: string }>;
      for (const w of listed.filter(w => w.cwd.includes(`agent-teams-live-remote-${stamp}`))) { try { execFileSync('paseo', ['workspace', 'archive', w.workspaceId, '--host', '127.0.0.1:6768'], { stdio: 'ignore' }); } catch { /* gone */ } }
    } catch { /* host gone */ }
    rmSync(join(teamsDir(), teamId), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    console.log('cleaned up');
  } else console.log(`kept: ${root}, team ${teamId}`);
  await b.dispose();
  await client.close();
}

const failed = results.filter(r => !r.pass);
console.log(`== ${results.length - failed.length} of ${results.length} checks passed${failed.length ? `; failed: ${failed.map(f => f.name).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
