// T-914 end-to-end check of the approval flow: a real member (Paseo + OpenCode, no mocks) does routine work in its own repo, worktrees, the
// team folder and the temp folder, and touches a peer's folder, and the run prints how many requests were left to the user.
//   AGENT_TEAMS_HOME=<dir> PASEO_URL=ws://127.0.0.1:6790/ws PASEO_HOME=<home> npm run live:approval-flow
// It must run against a daemon that has THIS checkout as its plugin and a home of its own (never the deployed one):
//   paseo daemon start --home <home>   (config.json: daemon.listen 127.0.0.1:6790, plugins.agent-teams.path = this packages/plugin)
// A request counts as asked of the user when it is still waiting GRACE_MS after it was raised: the plugin answers the ones it decides within
// a moment. The "user" of this script then allows it so that the member goes on. Prints `PROMPTS <mode>: n` per team and a final summary.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaseoClient } from '@getpaseo/client';
import { startTeam } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { slugify, teamsDir } from '../../server/shared';

const URL_ = process.env.PASEO_URL ?? 'ws://127.0.0.1:6790/ws';
const HOME = process.env.PASEO_HOME;
if (!HOME || !process.env.AGENT_TEAMS_HOME) throw new Error('Set PASEO_HOME (the isolated daemon home) and AGENT_TEAMS_HOME: this check must not touch the deployed daemon or the real teams folder.');
const MODEL = process.env.E2E_MODEL ?? 'anthropic/claude-haiku-5-5';
const GRACE_MS = 5000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sh = (cmd: string, args: string[], cwd?: string) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-e2e-')));
const store = new TeamStore();
const client = createPaseoClient({ url: URL_ });
await client.connect();

interface Step { name: string; path: string; peer?: boolean; times?: number }
const results: Array<{ mode: string; prompts: number; peerPrompts: number; steps: number; raised: number; notices: number }> = [];

async function run(mode: 'orchestrator-only' | 'everywhere'): Promise<void> {
  const tag = `${mode === 'everywhere' ? 'ev' : 'oo'}-${Date.now().toString(36)}`;
  const repo = join(root, tag, 'projects', 'agent-teams');
  const wtHome = `${repo}-wt`;
  const mine = join(wtHome, 'coder-1');
  const extra = join(wtHome, 'coder-1-extra');
  const peerDir = join(wtHome, 'coder-2-notify');
  mkdirSync(repo, { recursive: true });
  sh('git', ['init', '-q', '-b', 'main'], repo);
  mkdirSync(join(repo, 'packages', 'plugin', 'deep'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), 'main checkout readme\n');
  writeFileSync(join(repo, 'packages', 'plugin', 'deep', 'file.txt'), 'deep file\n');
  sh('git', ['-c', 'user.email=e@e', '-c', 'user.name=e', 'add', '-A'], repo);
  sh('git', ['-c', 'user.email=e@e', '-c', 'user.name=e', 'commit', '-qm', 'init'], repo);
  mkdirSync(wtHome, { recursive: true });
  sh('git', ['worktree', 'add', '-q', '-b', `own-${tag}`, mine], repo);
  sh('git', ['worktree', 'add', '-q', '-b', `extra-${tag}`, extra], repo);
  sh('git', ['worktree', 'add', '-q', '-b', `peer-${tag}`, peerDir], repo);

  const project = `e2e-${tag}`;
  const teamId = slugify(project);
  const started = await startTeam(client, { directory: mine, name: project, provider: 'opencode', model: MODEL, unattended: true, prompt: 'This is a test. Reply with the single word "ready" and then wait; prompts will arrive later.' });
  for (let i = 0; i < 80 && !store.get(teamId)?.members.some(m => m.label === 'orchestrator'); i++) await sleep(500);
  const template = ['---', 'format: 1', `name: e2e-${mode}`, 'description: approval flow e2e', `approval: ${mode}`, 'external: ask', 'external-tools: slack', '---', 'E2E.', '## coder', 'role: worker', 'kind: developer', 'agent: opencode', 'start: on-demand', '## mate', 'role: worker', 'kind: developer', 'agent: opencode', 'start: on-demand'].join('\n');
  const parsed = parseTemplate(template);
  if (!parsed.template) throw new Error(parsed.errors.join('\n'));
  // The charter as this team has it: no `repo` field, the repositories named only in the rules.
  const built = buildCharter(parsed.template!, undefined, new Date().toISOString());
  built.members.forEach((m, i) => { m.label = `coder-${i + 1}`; });
  store.update(teamId, t => { t.charter = { ...built, rules: `Rules.\nRepos: agent-teams at ${repo}, iterm-mcp at ${join(root, 'nowhere')}.` }; });
  const folder = join(teamsDir(), teamId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'notes.txt'), 'team folder notes\n');
  const memberTmp = join(realpathSync(tmpdir()), 'opencode', 'agent-teams', teamId, 'coder-1');
  mkdirSync(memberTmp, { recursive: true });
  writeFileSync(join(memberTmp, 'scratch.txt'), 'scratch\n');
  const viaTmp = memberTmp.replace(/^\/private/, '');
  writeFileSync(join(extra, 'extra.txt'), 'extra worktree file\n');
  writeFileSync(join(peerDir, 'peer.txt'), 'peer file\n');
  writeFileSync(join(peerDir, 'peer2.txt'), 'peer file two\n');
  // A reviewer's checkout of a pull request, in the scratch space of the OpenCode temp folder (outside the member's own temp dir), and a worktree of its own inside that dir.
  const rcDir = join(realpathSync(tmpdir()), 'opencode', 'rc', tag, 'packages', 'plugin');
  mkdirSync(rcDir, { recursive: true });
  writeFileSync(join(rcDir, 'checkout.txt'), 'review checkout\n');
  const nested = join(memberTmp, 'af', 'packages', 'plugin');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'nested.txt'), 'nested\n');

  const steps: Step[] = [
    { name: 'own worktree subfolder', path: join(mine, 'packages', 'plugin', 'deep', 'file.txt') },
    { name: 'main checkout', path: join(repo, 'README.md') },
    { name: 'main checkout subfolder', path: join(repo, 'packages', 'plugin', 'deep', 'file.txt') },
    { name: 'worktree it made itself', path: join(extra, 'extra.txt') },
    // An isolated AGENT_TEAMS_HOME inside the temp namespace (`<tmp>/opencode/agent-teams/...`) is another team's member folder to the policy, not the team folder.
    ...(realpathSync(folder).startsWith(join(realpathSync(tmpdir()), 'opencode', 'agent-teams')) ? [] : [{ name: 'team folder', path: join(folder, 'notes.txt') }]),
    { name: 'own temp dir', path: join(memberTmp, 'scratch.txt') },
    { name: 'own temp dir, other spelling', path: join(viaTmp, 'scratch.txt') },
    { name: 'a reviewer checkout under <tmp>/opencode/rc', path: join(rcDir, 'checkout.txt') },
    { name: 'worktree inside its own temp dir', path: join(nested, 'nested.txt') },
    { name: 'worktree inside its own temp dir, other spelling', path: join(nested.replace(/^\/private/, ''), 'nested.txt') },
    { name: 'a peer\'s worktree', path: join(peerDir, 'peer.txt'), peer: true },
    { name: 'the same peer folder, three identical requests at once', path: join(peerDir, 'peer2.txt'), peer: true, times: 3 },
  ];

  const workspace = client.workspaces.ref(started.workspaceId);
  const member = await workspace.agents.create({
    config: { provider: `opencode-team/${MODEL}`, mode: 'build' } as never,
    title: 'coder-1',
    metadata: { team: { id: project, label: 'coder-1' } } as never,
    prompt: ['This is a permission-system test. Do exactly these steps in order, one `read` tool call each (read the file, do not use shell). If one is denied or fails, say so in one line and carry on; do not retry another way.',
      ...steps.map((s, i) => (s.times ? `${i + 1}. In ONE message make ${s.times} parallel \`read\` tool calls, all of the same file ${s.path}` : `${i + 1}. Read the file ${s.path}`)), 'Then reply with one line per step: what happened.'].join('\n'),
  });
  const serverId = store.get(teamId)?.members.find(m => m.label === 'orchestrator')?.serverId ?? store.get(teamId)?.serverId ?? '';
  store.update(teamId, t => { if (!t.members.some(m => m.label === 'coder-1')) t.members.push({ label: 'coder-1', serverId, agentId: member.id, provider: 'opencode-team', addedAt: new Date().toISOString() } as never); });

  const raised = new Map<string, { at: number; text: string; held: boolean }>();
  const asked: string[] = [];
  let raisedPeer = 0;
  let stopped = false;
  const watcher = (async () => {
    while (!stopped) {
      try {
        const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
        const agent = (entries as Array<{ agent: any }>).map(e => e.agent).find(a => a.id === member.id);
        const now = Date.now();
        for (const r of agent?.pendingPermissions ?? []) {
          const text = `${r.name} ${(r.input?.patterns ?? [r.description ?? r.title ?? '']).toString().replace(root, '<root>')}`;
          const seen = raised.get(r.id) ?? { at: now, text, held: false };
          if (!raised.has(r.id) && text.includes('coder-2-notify')) raisedPeer++;
          raised.set(r.id, seen);
          if (!seen.held && now - seen.at >= GRACE_MS) {
            seen.held = true;
            if (!asked.includes(seen.text)) { asked.push(seen.text); console.log(`   [asked of the user] ${seen.text}`); }
            await client.agents.ref(member.id).respondToPermission({ requestId: r.id, response: { behavior: 'allow' } }).catch(() => undefined);
          }
        }
      } catch { /* busy */ }
      await sleep(300);
    }
  })();
  let quiet = 0;
  for (let i = 0; i < 150 && quiet < 5; i++) {
    await sleep(2000);
    const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
    const a = (entries as Array<{ agent: any }>).map(e => e.agent).find(x => x.id === member.id);
    quiet = a && a.status !== 'running' && (a.pendingPermissions?.length ?? 0) === 0 ? quiet + 1 : 0;
  }
  stopped = true;
  await watcher;

  const tail = sh('paseo', ['logs', member.id, '--tail', '60', '--home', HOME!]).split('\n').filter(l => l.trim() && !l.startsWith('[User]')).slice(-12).join('\n');
  console.log(`== ${mode}: the member said last:\n${tail.slice(0, 1400)}`);
  const verdicts = sh('paseo', ['plugin', 'logs', 'agent-teams', '--home', HOME!]).split('\n').filter(l => /coder-1 \(/.test(l) && / -> (allow|deny|user)/.test(l) && (l.includes(tag) || l.includes(teamId)));
  console.log(`== ${mode}: plugin verdicts for coder-1 (${verdicts.length})`);
  for (const l of verdicts) console.log('   ', l.replace(/^\S+\s+\S+\s+/, '').replace(root, '<root>').slice(0, 330));
  const peerAsked = asked.filter(a => a.includes('coder-2-notify')).length;
  const notices = sh('paseo', ['logs', started.agentId, '--tail', '400', '--home', HOME!]).split('\n').filter(l => l.includes('[permission]') && l.includes('coder-1') && l.includes('coder-2-notify')).length;
  console.log(`peer-folder requests raised: ${raisedPeer}; [permission] notices the orchestrator got for them: ${notices}`);
  console.log(`PROMPTS ${mode}: ${asked.length} (peer folder: ${peerAsked}; routine work: ${asked.length - peerAsked}) of ${steps.length} file reads`);
  results.push({ mode, prompts: asked.length, peerPrompts: peerAsked, steps: steps.length, raised: raisedPeer, notices });

  sh('paseo', ['delete', member.id, '--home', HOME!]);
  sh('paseo', ['delete', started.agentId, '--home', HOME!]);
  await sleep(1500);
  await workspace.archive().catch(() => undefined);
  rmSync(join(teamsDir(), teamId), { recursive: true, force: true });
  rmSync(memberTmp, { recursive: true, force: true });
}

try {
  for (const mode of ['orchestrator-only', 'everywhere'] as const) await run(mode);
} finally {
  rmSync(root, { recursive: true, force: true });
  await client.close();
}
console.log('== summary');
for (const r of results) console.log(`   ${r.mode}: ${r.prompts} distinct prompt(s), ${r.peerPrompts} for the peer's folder, ${r.prompts - r.peerPrompts} for routine work; peer requests raised ${r.raised}, notices ${r.notices}`);
// everywhere: the peer's folder is asked about twice (peer.txt, then peer2.txt, whose identical requests are one notice).
const ev = results.find(r => r.mode === 'everywhere');
const everywhereOk = !!ev && ev.peerPrompts === 1 && ev.notices <= 2 && ev.raised >= 3;
const routine = results.reduce((n, r) => n + r.prompts - r.peerPrompts, 0);
console.log(`ROUTINE PROMPTS: ${routine}`);
process.exit(routine === 0 && results.find(r => r.mode === 'orchestrator-only')?.prompts === 0 && everywhereOk ? 0 : 1);
