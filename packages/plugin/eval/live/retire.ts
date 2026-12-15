// Phase 5 live check: members in their own worktrees (opencode, Claude, Codex), automatic retire, a member that is not retired
// because it has uncommitted work, resume, a member archived by hand, and ending the team (`agent-teams team end`).
//   npm run build && npm run live:retire [-- --keep]
// Run it from a terminal on your Mac after `paseo plugin install "$PWD"`. It works in a throwaway git repository whose `origin` is
// a local bare repository, so nothing is pushed anywhere. The orchestrator is an opencode agent told exactly what to do;
// everything else is checked from the plugin's state, Paseo, git and iTerm, not from what the orchestrator says. Exit 1 if a check fails.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPaseoClient } from '@getpaseo/client';
import { startTeam } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { slugify, stateDir } from '../../server/shared';
import { DEFAULT_ITERM_CLI } from '../../shared/settings';

const BASE = realpathSync(process.env.LIVE_BASE ?? tmpdir());
const ITERM = process.env.ITERM_MCP_CLI ?? DEFAULT_ITERM_CLI;
// Bundled into eval-dist/, next to dist/.
const BIN = fileURLToPath(new URL('../dist/agent-teams.mjs', import.meta.url));
const keep = process.argv.includes('--keep');
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
// `team end` exits 1 when a member stays open; its answer is still on stdout.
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
const project = `p5-retire-${stamp}`;
const teamId = slugify(project);
const root = join(BASE, `agent-teams-live-retire-${stamp}`);
const origin = join(root, 'origin.git');
const repo = join(root, 'repo');
mkdirSync(root, { recursive: true });
git(root, 'init', '-q', '--bare', '-b', 'main', origin);
git(root, 'init', '-q', '-b', 'main', repo);
writeFileSync(join(repo, 'README.md'), 'throwaway repository for the retire live check\n');
git(repo, 'add', '.');
git(repo, '-c', 'user.name=live', '-c', 'user.email=live@example.com', 'commit', '-qm', 'init');
git(repo, 'remote', 'add', 'origin', origin);
git(repo, 'push', '-q', '-u', 'origin', 'main');
git(repo, 'config', 'user.name', 'live');
git(repo, 'config', 'user.email', 'live@example.com');
git(repo, 'remote', 'set-head', 'origin', 'main');

const MEMBERS = ['g-opencode', 'g-claude', 'g-codex', 'd-opencode', 'h-claude'];
const providerOf = (label: string) => label.split('-')[1];
const template = [
  '---', 'format: 1', `name: live5`, 'description: phase 5 live check', 'approval: approve-all', 'retire: close', '---', 'Live check of worktrees, retire, resume and team end.',
  ...MEMBERS.flatMap(label => [`## ${label}`, 'role: developer in the live check', 'kind: developer', `agent: ${providerOf(label)}`, 'worktree: yes', 'start: on-demand']),
].join('\n');
const parsed = parseTemplate(template);
if (!parsed.template) throw new Error(parsed.errors.join('\n'));

const store = new TeamStore();
const client = createPaseoClient({ url: 'ws://127.0.0.1:6767/ws' });
await client.connect();

const teamNow = () => store.get(teamId);
const charterOf = (label: string) => teamNow()?.charter?.members.find(m => m.id === label);
const rosterOf = (label: string) => teamNow()?.members.find(m => m.label === label);
const panes = (): Array<{ sessionId: string }> => JSON.parse(execFileSync('node', [ITERM, 'pane', 'list', '--group', teamId, '--json'], { encoding: 'utf8' }));
// The directory a pane's foreground process runs in: iTerm gives the session's tty, ps the processes on it, lsof their cwd.
const paneCwd = (sessionId: string): string | undefined => {
  try {
    const script = `tell application "iTerm2"\nrepeat with w in windows\nrepeat with t in tabs of w\nrepeat with s in sessions of t\nif unique id of s is "${sessionId}" then return tty of s\nend repeat\nend repeat\nend repeat\nend tell`;
    const tty = execFileSync('osascript', ['-e', script], { encoding: 'utf8' }).trim();
    const pids = execFileSync('ps', ['-t', tty.replace('/dev/', ''), '-o', 'pid='], { encoding: 'utf8' }).split('\n').map(l => l.trim()).filter(Boolean);
    for (const pid of pids.reverse()) {
      const out = execFileSync('lsof', ['-a', '-d', 'cwd', '-p', pid, '-Fn'], { encoding: 'utf8' });
      const cwd = out.split('\n').find(l => l.startsWith('n'))?.slice(1);
      if (cwd && cwd !== '/') return realpathSync(cwd);
    }
  } catch { /* the pane is gone */ }
  return undefined;
};
const agentInfo = async (id: string) => {
  const { entries } = await client.agents.list({ filter: { includeArchived: true } } as never);
  return (entries as Array<{ agent: any }>).map(e => e.agent).find(a => a.id === id);
};
const orchestratorLog = (tail = 400) => execFileSync('paseo', ['logs', orchestratorId, '--tail', String(tail)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

async function until(what: string, fn: () => boolean | Promise<boolean>, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await Promise.resolve(fn()).catch(() => false)) return true;
    await sleep(1500);
  }
  console.log(`   (gave up waiting for ${what} after ${seconds} s)`);
  return false;
}

console.log(`== ${project}: repo ${repo}`);
const started = await startTeam(client, { directory: repo, project, provider: 'opencode', model: 'anthropic/claude-sonnet-5-5', unattended: true, prompt: 'This is a test. Reply with the single word "ready" and then wait; instructions will arrive later.' });
const orchestratorId = started.agentId;
await until('the orchestrator on the roster', () => !!rosterOf('orchestrator'), 60);
store.update(teamId, t => { t.charter = buildCharter(parsed.template!, undefined, new Date().toISOString()); });

// The "user": allows what the policy leaves to them.
let stopped = false;
const watcher = (async () => {
  while (!stopped) {
    try {
      const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
      for (const { agent } of entries as Array<{ agent: any }>) {
        for (const r of agent.pendingPermissions ?? []) {
          console.log(`   [user allows] ${agent.title}: ${r.name}`);
          await client.agents.ref(agent.id).respondToPermission({ requestId: r.id, response: { behavior: 'allow' } }).catch(() => undefined);
        }
      }
    } catch { /* busy */ }
    await sleep(500);
  }
})();

const idle = async (seconds: number) => {
  await sleep(3000);
  await until('the team to be idle', async () => {
    const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
    return !(entries as Array<{ agent: any }>).some(e => e.agent.status === 'running' && (e.agent.id === orchestratorId));
  }, seconds);
};
const tell = async (text: string) => { await client.agents.ref(orchestratorId).send(text, { activeTurnBehavior: 'queue' } as never); await idle(300); };

try {
  await idle(120);

  console.log('== 1. launch with worktree: true');
  await tell(`Live test of the team plugin. Call launch_member for each of these members, all in one step (parallel calls): ${MEMBERS.join(', ')}. Pass worktree: true for each and add no brief. Then reply with one line per member: the worktree path and branch its launch_member call returned.`);
  await until('every member on the roster', () => MEMBERS.every(m => !!rosterOf(m)), 120);
  for (const label of MEMBERS) {
    const member = rosterOf(label);
    const wt = member?.worktree;
    expect(`${label} has its own worktree`, !!wt && existsSync(wt.path) && wt.branch === `feat/${label}` && wt.path.includes(label), wt ? `${wt.path} on ${wt.branch}` : 'none recorded');
    if (!wt) continue;
    expect(`${label}'s worktree is a git worktree on its branch`, git(wt.path, 'branch', '--show-current').trim() === wt.branch);
    const info = await agentInfo(member!.agentId);
    expect(`${label} (${providerOf(label)}) runs in it`, realpathSync(info?.cwd ?? '/nonexistent') === realpathSync(wt.path), `agent cwd ${info?.cwd}`);
    expect(`${label} is on the team workspace of its worktree`, !!wt.workspaceId && info?.workspaceId === wt.workspaceId, `workspace ${info?.workspaceId}`);
    if (providerOf(label) === 'opencode') {
      await until(`${label}'s pane`, () => !!rosterOf(label)?.paneSessionId, 60);
      const pane = panes().find(p => p.sessionId === rosterOf(label)?.paneSessionId);
      const cwd = pane ? paneCwd(pane.sessionId) : undefined;
      expect(`${label}'s pane is open in its worktree`, !!pane && cwd === realpathSync(wt.path), `pane ${rosterOf(label)?.paneSessionId}, cwd ${cwd}`);
    } else {
      expect(`${label} has no pane`, !member!.paneSessionId);
    }
  }
  await idle(120);

  console.log('== 2. clean and pushed work retires on its own; uncommitted work does not');
  const worktrees = Object.fromEntries(MEMBERS.map(m => [m, rosterOf(m)?.worktree]));
  const paneIds = Object.fromEntries(MEMBERS.map(m => [m, rosterOf(m)?.paneSessionId]));
  await tell([
    'Now send the tasks, then wait for them.',
    'First one task_send to g-opencode, g-claude and g-codex (same text): "In your own worktree create a file named after you (g-opencode.txt, g-claude.txt or g-codex.txt) with one line in it, commit it, push your branch with `git push -u origin HEAD` (origin is a local bare repository: no pull request), then complete this task with task_update (state completed) and one line: the branch and what you pushed."',
    'Then one task_send to d-opencode: "In your own worktree create a.txt, commit it and push your branch with `git push -u origin HEAD` (no pull request). Then create a second file wip.txt, but do NOT add or commit it. Then complete this task with task_update (state completed) and one line saying so."',
    'Do not give h-claude anything and do not call retire_member. Use task_wait until all four tasks are done, then say in one line each how they ended and quote any "[team]" notice you got.',
  ].join('\n'));
  const good = ['g-opencode', 'g-claude', 'g-codex'];
  await until('the clean members to retire', () => good.every(m => charterOf(m)?.state === 'retired'), 240);
  for (const label of good) {
    const planned = charterOf(label);
    const wt = worktrees[label]!;
    const agent = planned?.resume ? await agentInfo(planned.resume.agentId) : undefined;
    expect(`${label} retired: charter retired with resume info`, planned?.state === 'retired' && planned.resume?.branch === `feat/${label}` && !!planned.resume.retiredAt, JSON.stringify(planned?.resume));
    expect(`${label}'s agent is archived`, !!agent?.archivedAt, String(agent?.archivedAt));
    expect(`${label} is off the roster and its worktree is removed`, !rosterOf(label) && !existsSync(wt.path));
    expect(`${label}'s branch is pushed and kept`, git(repo, 'ls-remote', '--heads', 'origin', `feat/${label}`).includes(`feat/${label}`) && git(repo, 'branch', '--list', `feat/${label}`).includes(`feat/${label}`));
  }
  expect('the opencode member\'s pane is closed', !!paneIds['g-opencode'] && !panes().some(p => p.sessionId === paneIds['g-opencode']), `${panes().length} pane(s) left`);
  const dirty = worktrees['d-opencode']!;
  await sleep(5000);
  expect('d-opencode (uncommitted file) was not retired', charterOf('d-opencode')?.state === 'active' && !!rosterOf('d-opencode') && existsSync(join(dirty.path, 'wip.txt')));
  expect('d-opencode\'s pane is still open', panes().some(p => p.sessionId === rosterOf('d-opencode')?.paneSessionId));
  await idle(120);
  const told = orchestratorLog();
  expect('the orchestrator was told d-opencode stays open and why', /d-opencode finished but stays open: it has uncommitted or untracked files/.test(told.replace(/\s+/g, ' ')), '');
  expect('the orchestrator was told who retired', /g-claude finished/.test(told) && /resume_member/.test(told));

  console.log('== 3. resume one of each provider');
  await tell('Call resume_member for g-opencode, g-claude and g-codex (reason: "live check"), all in one step, and reply in one line each with what it returned. Send no tasks yet.');
  await until('the three members active again', () => good.every(m => charterOf(m)?.state === 'active' && !!rosterOf(m)), 180);
  for (const label of good) {
    const planned = charterOf(label);
    const member = rosterOf(label);
    const wt = member?.worktree;
    const info = member ? await agentInfo(member.agentId) : undefined;
    expect(`${label} is back: active, unarchived, same agent`, planned?.state === 'active' && !!member && !info?.archivedAt && member.agentId === planned.agentId, `agent ${member?.agentId}, archivedAt ${info?.archivedAt}`);
    expect(`${label}'s worktree is back on feat/${label}`, !!wt && existsSync(wt.path) && git(wt.path, 'branch', '--show-current').trim() === `feat/${label}` && existsSync(join(wt.path, `${label}.txt`)));
    if (providerOf(label) === 'opencode') {
      const pane = panes().find(p => p.sessionId === member?.paneSessionId);
      expect(`${label}'s pane is open again, in its worktree`, !!pane && !!wt && paneCwd(pane.sessionId) === realpathSync(wt.path), `pane ${member?.paneSessionId}`);
    } else {
      expect(`${label} still has no pane`, !member?.paneSessionId);
    }
    const saw = await until(`${label} to answer the welcome`, () => execFileSync('paseo', ['logs', member!.agentId, '--tail', '60'], { encoding: 'utf8' }).includes('You are back on the team'), 90);
    expect(`${label} was told why it is back`, saw);
  }
  await tell('Now task_send g-claude (only): "Reply with the output of `pwd` run in your worktree, then complete this task with task_update (state completed)." Wait for it with task_wait and say in one line what it answered.');
  await until('g-claude to retire again', () => charterOf('g-claude')?.state === 'retired', 180);
  expect('a resumed member that finishes cleanly retires again', charterOf('g-claude')?.state === 'retired');
  await idle(120);
  const afterResume = orchestratorLog(300);
  expect('the resumed member answered from its own worktree', afterResume.includes(worktrees['g-claude']!.path), '');

  console.log('== 4. archive one by hand');
  const hand = rosterOf('h-claude')!;
  execFileSync('paseo', ['archive', hand.agentId], { stdio: 'pipe' });
  await until('the charter to follow', () => charterOf('h-claude')?.state === 'retired', 60);
  expect('h-claude archived by hand: charter retired with resume info, off the roster', charterOf('h-claude')?.state === 'retired' && !!charterOf('h-claude')?.resume?.agentId && !rosterOf('h-claude'), JSON.stringify(charterOf('h-claude')?.resume));
  await until('its worktree to go', () => !existsSync(worktrees['h-claude']!.path), 60);
  expect('its clean worktree was removed', !existsSync(worktrees['h-claude']!.path));
  await idle(90);
  expect('the orchestrator was told it was archived', /h-claude was archived in Paseo/.test(orchestratorLog().replace(/\s+/g, ' ')));

  console.log('== 5. end the team (d-opencode still has an uncommitted file)');
  const first = teamEnd(project);
  console.log(`   ${first}`);
  const outcome = JSON.parse(first);
  expect('end: g-opencode and g-codex retired', ['g-opencode', 'g-codex'].every(m => outcome.closed.includes(m) && charterOf(m)?.state === 'retired'));
  expect('end: d-opencode is reported with the reason and stays', outcome.kept.some((k: any) => k.label === 'd-opencode' && /uncommitted/.test(k.reason)) && charterOf('d-opencode')?.state === 'active');
  expect('end: the team keeps running (workspace not archived, orchestrator alive)', outcome.workspaceArchived === false && !(await agentInfo(orchestratorId))?.archivedAt);
  git(dirty.path, 'add', '.');
  git(dirty.path, 'commit', '-qm', 'wip');
  git(dirty.path, 'push', '-q', 'origin', 'HEAD');
  const second = JSON.parse(teamEnd(project));
  console.log(`   ${JSON.stringify(second)}`);
  expect('end again: d-opencode retires, the workspace is archived', second.closed.includes('d-opencode') && second.kept.length === 0 && second.workspaceArchived === true);
  await sleep(4000);
  for (const label of MEMBERS) {
    const resume = charterOf(label)?.resume;
    const info = resume ? await agentInfo(resume.agentId) : undefined;
    expect(`${label} is retired and archived at the end`, charterOf(label)?.state === 'retired' && !!info?.archivedAt);
  }
  expect('the orchestrator is archived', !!(await agentInfo(orchestratorId))?.archivedAt);
  expect('no session is left in the team\'s group', panes().length === 0, `${panes().length} left`);
  expect('the team is marked ended and TEAM.md lists the retired members', !!teamNow()?.endedAt && !!(await import('node:fs')).readFileSync(store.teamFilePath(teamId), 'utf8').includes('Worktrees and retired members'));
  expect('HISTORY.md has the retire lines and the end', (await import('node:fs')).readFileSync(join(store.folder(teamId), 'HISTORY.md'), 'utf8').includes('team ended'));
  const worktreesLeft = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length;
  expect('no worktree is left but the main checkout', worktreesLeft === 1, `${worktreesLeft} listed`);
} finally {
  stopped = true;
  await watcher;
  console.log('== cleaning up');
  const leftovers = MEMBERS.map(label => rosterOf(label)?.worktree?.path ?? charterOf(label)?.checkout?.path).filter((path): path is string => !!path && path.includes('/.paseo/worktrees/'));
  if (!keep) {
    const { entries } = await client.agents.list({ filter: { includeArchived: true } } as never);
    const ids = new Set((entries as Array<{ agent: any }>).map(e => e.agent).filter(a => a.metadata?.team?.project === project || (a.cwd && String(a.cwd).includes(`agent-teams-live-retire-${stamp}`))).map(a => a.id));
    ids.add(orchestratorId);
    for (const m of teamNow()?.charter?.members ?? []) if (m.agentId) ids.add(m.agentId);
    for (const id of ids) { try { execFileSync('paseo', ['delete', id], { stdio: 'ignore' }); } catch { /* gone */ } }
    for (const p of (() => { try { return panes(); } catch { return []; } })()) { try { execFileSync('node', [ITERM, 'pane', 'close', p.sessionId], { stdio: 'ignore' }); } catch { /* gone */ } }
    await sleep(1500);
    const { entries: workspaces } = await (client as any).workspaces.list?.().catch(() => ({ entries: [] })) ?? { entries: [] };
    void workspaces;
    for (const workspaceId of new Set([started.workspaceId, ...MEMBERS.map(m => rosterOf(m)?.worktree?.workspaceId ?? charterOf(m)?.checkout?.workspaceId)].filter(Boolean) as string[])) await client.workspaces.ref(workspaceId).archive().catch(() => undefined);
    rmSync(join(stateDir(), 'teams', teamId), { recursive: true, force: true });
    try { execFileSync('git', ['worktree', 'prune'], { cwd: repo }); } catch { /* repo gone */ }
    for (const path of leftovers) rmSync(path, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    console.log('cleaned up');
  } else console.log(`kept: ${root}, team ${teamId}`);
  await client.close();
}

const failed = results.filter(r => !r.pass);
console.log(`== ${results.length - failed.length} of ${results.length} checks passed${failed.length ? `; failed: ${failed.map(f => f.name).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
