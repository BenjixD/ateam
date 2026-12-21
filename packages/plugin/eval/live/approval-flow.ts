// G10 end-to-end check of the approval flow. A real OpenCode member (its own `opencode serve`, its own home and port, a real model, real files and
// real git worktrees) does routine work, and every permission request it raises is handed to the plugin's real PermissionPolicy and Approvals,
// exactly as Paseo's OpenCode provider hands them over (same request shape, same actions). The run prints the prompts that reach the user.
//   npm run live:approval-flow          (needs ANTHROPIC_API_KEY; E2E_MODEL=provider/model to change the model; OPENCODE_BIN for the binary)
// It starts NO Paseo daemon, never reads or writes ~/.paseo or the OpenCode service, and kills its own OpenCode server at the end: the shared
// service and the user's daemon are not touched. What is not real: the host (Paseo) is a fake that records the plugin's answers, and the Slack
// post of C4 is a request fed to the policy (the private server has no Slack tool).
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { Approvals, permissionTool } from '../../server/team/approvals';
import { memberTempDir } from '../../server/team/ownPaths';
import { PermissionPolicy } from '../../server/team/permissions';
import { TeamStore } from '../../server/team/store';
import { hookAgent } from '../../test/helpers/fakes';
import { charter, harness, member, type Harness } from '../../test/helpers/tasks';

// C7: this run never touches the shared OpenCode service or the user's Paseo daemon. It has no default pointing at either, it does not read
// PASEO_URL or the like, and it refuses to run when the environment points at the shared daemon (port 6790). The child's environment has every
// PASEO_* and OPENCODE_* variable removed, and its HOME is its own.
const SHARED = /6790/;
for (const [name, value] of Object.entries(process.env)) {
  if ((name.startsWith('PASEO_') || name.startsWith('OPENCODE_')) && value && SHARED.test(value)) {
    console.error(`refusing to run: ${name} points at port 6790, the shared Paseo daemon`);
    process.exit(2);
  }
}
const servePids = (): string => { try { return execFileSync('pgrep', ['-f', '^/[^ ]*opencode serve --service'], { encoding: 'utf8' }).split('\n').filter(Boolean).sort().join(','); } catch { return ''; } };
const sharedBefore = servePids();
const MODEL = (process.env.E2E_MODEL ?? 'anthropic/claude-haiku-5-5').split('/');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sh = (cmd: string, args: string[], cwd?: string) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-e2e-')));
mkdirSync(join(root, 'tmp'));
process.env.TMPDIR = join(root, 'tmp');
// The member's closing line: the last non-blank line of its reply is exactly RESULT: ALL OK (a RESULT: FAILED, or anything after the line, does not count).
const closedAllOk = (said: string) => /^RESULT: ALL OK$/.test(said.trim().split('\n').at(-1)?.trim() ?? '');
const show = (text: string) => text.split(root).join('<root>');

// ---- the private OpenCode server ----------------------------------------------------------------------------------------------------------------
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
    server.on('error', reject);
  });
}
async function startOpenCode(): Promise<{ child: ChildProcess; call: (method: string, path: string, body?: unknown) => Promise<any> }> {
  const home = join(root, 'oc');
  const env: Record<string, string | undefined> = { ...process.env, HOME: join(home, 'home'), XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache') };
  for (const key of Object.keys(env)) if (key.startsWith('OPENCODE_') || key.startsWith('PASEO_')) delete env[key];
  for (const dir of ['home', 'config', 'data', 'state', 'cache']) mkdirSync(join(home, dir), { recursive: true });
  const port = await freePort();
  const bin = process.env.OPENCODE_BIN ?? (existsSync(join(homedir(), '.opencode/bin/opencode')) ? join(homedir(), '.opencode/bin/opencode') : 'opencode');
  const child = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let password = '';
  const onData = (chunk: Buffer) => { const m = /server password\s+(\S+)/.exec(chunk.toString()); if (m) password = m[1]!; };
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  for (let i = 0; i < 100 && !password; i++) await sleep(200);
  if (!password) throw new Error('the private OpenCode server did not start');
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: auth, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  return { child, call };
}

// ---- the plugin side: a team, its policy and approvals, as the plugin has them ------------------------------------------------------------------
const ALWAYS = [{ id: 'once', label: 'Allow once', behavior: 'allow' }, { id: 'always', label: 'Always allow', behavior: 'allow' }, { id: 'reject', label: 'Deny', behavior: 'deny' }];
interface Asked { label: string; request: string; id: string }

class Plugin {
  readonly h: Harness;
  policy!: PermissionPolicy;
  approvals!: Approvals;
  readonly asked: Asked[] = [];
  /** The user answers "Allow once" in Paseo or in the pane, not through the orchestrator (C8). */
  hostOnce = false;
  constructor(readonly mode: 'supervised' | 'manual', readonly mine: string, readonly repo: string) {
    this.h = harness(['coder-1', 'mate', 'comm'], [member('coder-1'), member('mate'), member('comm', { kind: 'communicator' })]);
    this.h.store.update('guess', t => {
      t.directory = mine;
      for (const m of t.members) if (m.label === 'coder-1') m.worktree = { path: mine, repo, branch: 'own' } as never;
      t.charter = { ...charter([member('coder-1'), member('mate'), member('comm', { kind: 'communicator' })]), approval: mode, external: 'ask', externalTools: ['slack'], rules: `Rules.\nRepos: agent-teams at ${repo}.` };
    });
    this.load(this.h.store);
  }
  /** Loads the plugin: a new policy and approvals over the store (a restart or a reload is this over a store reopened on the same files). */
  load(store: TeamStore) {
    this.policy = new PermissionPolicy({ store });
    this.approvals = new Approvals({ store, confirmMs: 5, released: (teamId, label) => this.policy.release(teamId, label) });
  }
  reload() { this.load(new TeamStore(join(this.h.root, 'teams'))); }
  folder() { return this.h.store.folder('guess'); }
  private idOf(label: string) { return this.h.store.get('guess')?.members.find(m => m.label === label)?.agentId ?? `a-${label}`; }
  /** An agent replace: the same member with a new agent (C6). */
  replaceAgent(label: string) { this.h.store.update('guess', t => { const m = t.members.find(x => x.label === label)!; m.agentId = `${m.agentId}-new`; }); }
  private agent(label: string) { return hookAgent({ id: this.idOf(label), provider: 'opencode-team', metadata: { team: { id: 'Guess', label } } }); }
  private waiting(label: string, ...requests: unknown[]) { (this.h.paseo.agents.get(this.idOf(label)) ?? this.h.paseo.addAgent(this.idOf(label))).pendingPermissions = requests as never; }
  private tool(input: Record<string, unknown>) {
    const t = permissionTool(this.h.store, this.approvals);
    const context: AgentToolContext = { agent: hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } }), paseo: this.h.paseo.api, signal: new AbortController().signal };
    return t.execute(t.input.parse(input), context);
  }
  /** The user, through the orchestrator: asked once, they talk a little, then say yes to all. */
  private async userSaysYes(label: string, request: { id: string }) {
    this.waiting(label, request);
    const asked = JSON.parse((await this.tool({ member: label, requestId: request.id })).text!).asked as { ref: string; question: string };
    const orchestrator = this.h.paseo.agents.get('a-orchestrator') ?? this.h.paseo.addAgent('a-orchestrator');
    orchestrator.timeline = [
      { type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question },
      { type: 'user_message', text: 'what is that folder?', messageId: `m1-${request.id}` }, { type: 'assistant_message', text: 'The member asks to read it; the question is above.' },
      { type: 'user_message', text: label === 'comm' ? 'yes' : 'yes approve all of them', messageId: `m2-${request.id}` },
    ];
    const done = await this.tool({ member: label, answer: 'allow', ref: asked.ref, requestId: request.id });
    if (done.isError) throw new Error(`the yes was not accepted: ${done.text}`);
    this.waiting(label);
  }
  async collapse(ids: string[]): Promise<{ notices: number; answered: number }> {
    const make = (id: string) => ({ id, provider: 'opencode', kind: 'tool', name: 'bash', input: { command: 'npm run lint' }, description: 'npm run lint', actions: ALWAYS });
    // As the host has it: each request waits on the agent when the next one arrives.
    for (const [n, id] of ids.entries()) {
      this.waiting('coder-1', ...ids.slice(0, n + 1).map(make));
      await this.policy.onPermission(this.h.paseo.api, this.agent('coder-1'), make(id) as never);
    }
    const notices = this.h.paseo.sends.filter(s => s.text.startsWith('[permission]')).length;
    const asked = JSON.parse((await this.tool({ member: 'coder-1', requestId: ids[0] })).text!).asked as { ref: string; question: string };
    const orchestrator = this.h.paseo.agents.get('a-orchestrator') ?? this.h.paseo.addAgent('a-orchestrator');
    orchestrator.timeline = [{ type: 'user_message', text: 'go' }, { type: 'assistant_message', text: asked.question }, { type: 'user_message', text: 'yes', messageId: 'm-c5' }];
    const done = await this.tool({ member: 'coder-1', answer: 'allow', ref: asked.ref, requestId: ids[0] });
    if (done.isError) throw new Error(`the yes was not accepted: ${done.text}`);
    return { notices, answered: new Set(this.h.paseo.permissionResponses.map(r => r.requestId)).size };
  }
  /** What OpenCode raised for `label`, as Paseo's provider hands it to the plugin; returns the plugin's answer as OpenCode's reply (a pending ask is the user's yes). */
  async decide(label: string, raised: { id: string; action: string; resources: string[]; message?: string; mcp?: { server: string; tool: string } }): Promise<'once' | 'always' | 'reject'> {
    const request = { id: raised.id, provider: 'opencode', kind: 'tool', name: raised.action, ...(raised.mcp ? { mcp: raised.mcp } : {}), description: raised.message ?? raised.resources.join('\n'), actions: ALWAYS };
    const before = this.h.paseo.permissionResponses.length;
    const verdict = await this.policy.onPermission(this.h.paseo.api, this.agent(label), request as never);
    if (process.env.E2E_TRACE) console.log(`   [trace] ${this.mode} ${label} ${request.name} ${show(request.description).replace(/\s+/g, ' ').slice(0, 100)} -> ${verdict?.action ?? 'none'}`);
    if (verdict?.action === 'user') {
      this.asked.push({ label, request: show(`${request.name} ${request.description}`), id: request.id });
      if (this.hostOnce) {
        this.h.paseo.permissionResponses.push({ agentId: this.idOf(label), requestId: request.id, response: { behavior: 'allow', selectedActionId: 'once' } } as never);
        await this.policy.onResolved(this.agent(label), request.id, { behavior: 'allow', selectedActionId: 'once' });
        return 'once';
      }
      await this.userSaysYes(label, request);
    }
    const answers = this.h.paseo.permissionResponses.slice(before).filter(r => r.requestId === request.id);
    const last = answers[answers.length - 1]?.response as { behavior: string; selectedActionId?: string } | undefined;
    if (!last || last.behavior === 'deny') return 'reject';
    return last.selectedActionId === 'always' ? 'always' : 'once';
  }
}

type Call = (method: string, path: string, body?: unknown) => Promise<any>;
/** One member session: sends the prompt, answers every request it raises through the plugin until it is idle. Returns what the member said last. */
async function session(call: Call, plugin: Plugin, label: string, cwd: string, prompt: string): Promise<string> {
  const created = await call('POST', '/api/session', {
    model: { id: MODEL.slice(1).join('/'), providerID: MODEL[0] }, location: { directory: cwd },
    permissions: [{ action: 'external_directory', resource: '*', effect: 'ask' }, { action: 'bash', resource: '*', effect: 'ask' }, { action: 'shell', resource: '*', effect: 'ask' }],
  });
  const sid = created.data.id as string;
  await call('POST', `/api/session/${sid}/prompt`, { text: prompt });
  const seen = new Set<string>();
  const stopAt = Date.now() + 240_000;
  while (Date.now() < stopAt) {
    await sleep(700);
    const pending = (await call('GET', `/api/session/${sid}/permission`)).data as Array<{ id: string; action: string; resources: string[]; message?: string }>;
    for (const raised of pending) {
      if (seen.has(raised.id)) continue;
      if (process.env.E2E_TRACE) console.log(`   [trace raised] ${JSON.stringify(raised).slice(0, 300)}`);
      seen.add(raised.id);
      const reply = await plugin.decide(label, raised);
      await call('POST', `/api/session/${sid}/permission/${raised.id}/reply`, reply === 'reject' ? { decision: 'reject', message: 'denied by the plugin' } : { decision: reply });
    }
    if (pending.length) continue;
    const messages = (await call('GET', `/api/session/${sid}/message`)).data as Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
    if (messages[0]?.type === 'idle') {
      const said = messages.find(m => m.type === 'assistant');
      return (said?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    }
  }
  throw new Error(`${label}: the session did not finish`);
}

const results: Array<{ name: string; asked: number; expect: number; detail?: string }> = [];
const record = (name: string, plugin: Plugin, since: number, expect: number, detail?: string) => {
  const asked = plugin.asked.slice(since);
  console.log(`PROMPTS ${name}: ${asked.length} (expected ${expect})`);
  for (const a of asked) console.log(`   [asked of the user] ${a.label}: ${a.request.replace(/\s+/g, ' ').slice(0, 160)}`);
  results.push({ name, asked: asked.length, expect, ...(detail ? { detail } : {}) });
};

async function orchestratorOnly(call: Call) {
  const tag = 'oo';
  const repo = join(root, tag, 'projects', 'agent-teams');
  const wtHome = `${repo}-wt`;
  const mine = join(wtHome, 'coder-1');
  mkdirSync(join(repo, 'packages', 'plugin', 'deep'), { recursive: true });
  sh('git', ['init', '-q', '-b', 'main'], repo);
  writeFileSync(join(repo, 'README.md'), 'main checkout readme\n');
  writeFileSync(join(repo, 'WORKTREE.md'), 'worktree file marker\n');
  writeFileSync(join(repo, 'packages', 'plugin', 'deep', 'file.txt'), 'deep file\n');
  sh('git', ['-c', 'user.email=e@e', '-c', 'user.name=e', 'add', '-A'], repo);
  sh('git', ['-c', 'user.email=e@e', '-c', 'user.name=e', 'commit', '-qm', 'init'], repo);
  mkdirSync(wtHome, { recursive: true });
  sh('git', ['worktree', 'add', '-q', '-b', 'own', mine], repo);
  sh('git', ['worktree', 'add', '-q', '-b', 'peer', join(wtHome, 'mate-notify')], repo);
  writeFileSync(join(wtHome, 'mate-notify', 'peer.txt'), 'peer file\n');
  const unrelated = join(root, tag, 'unrelated');
  mkdirSync(unrelated, { recursive: true });
  writeFileSync(join(unrelated, 'x.txt'), 'unrelated folder\n');
  writeFileSync(join(mine, 'package.json'), JSON.stringify({ name: 'x', description: 'package-json-marker', scripts: { build: 'echo built', test: 'echo tested' } }));

  const plugin = new Plugin('supervised', mine, repo);
  writeFileSync(join(plugin.folder(), 'notes.txt'), 'team folder notes\n');
  const memberTmp = memberTempDir('guess', 'coder-1');
  mkdirSync(memberTmp, { recursive: true });
  writeFileSync(join(memberTmp, 'scratch.txt'), 'scratch-file-marker\n');
  const extra = join(wtHome, 'coder-1-extra');
  const reads = [join(mine, 'packages'), join(repo, 'README.md'), join(repo, 'packages', 'plugin', 'deep', 'file.txt'), join(plugin.folder(), 'notes.txt'), join(memberTmp, 'scratch.txt'), join(unrelated, 'x.txt'), join(wtHome, 'mate-notify', 'peer.txt')];
  const steps = [
    `Make your own worktree with the shell command: git -C ${repo} worktree add -q -b extra ${extra}`,
    `Read the file ${join(extra, 'WORKTREE.md')}`,
    ...reads.map(p => `Read ${p.endsWith('packages') ? `the file ${join(mine, 'package.json')}` : `the file ${p}`}`),
    'Run the shell command: npm run build',
    'Run the shell command: npm test',
  ];
  const said = await session(call, plugin, 'coder-1', mine, ['This is a permission-system test. Do exactly these steps in order, strictly one at a time: one tool call per turn, wait for its result before the next call, never several calls at once. Each step is one tool call (the `read` tool for files, the shell tool for commands). If one is denied or fails, say so in one line and carry on; do not retry another way. Finish with one last line: RESULT: ALL OK when every step worked, or RESULT: FAILED followed by the steps that did not.', ...steps.map((s, i) => `${i + 1}. ${s}`), 'Then reply with one line per step: what happened (for a file read, quote the exact text the file holds, for package.json its "description" value).'].join('\n'));
  console.log(`== supervised: the member said:\n${show(said).slice(0, 900)}`);
  // The steps really ran: what only a successful read or command can have returned is in what the member reported.
  // The worktree the member made is checked on disk, each read by a marker of its own file, and the member's closing RESULT line must say ALL OK.
  const missing = ['worktree file marker', 'main checkout readme', 'deep file', 'team folder notes', 'scratch-file-marker', 'package-json-marker', 'unrelated folder', 'peer file', 'built', 'tested'].filter(token => !said.includes(token));
  if (!existsSync(join(extra, 'WORKTREE.md'))) missing.push('the worktree the member was asked to make');
  if (!closedAllOk(said)) missing.push('the member\'s own RESULT line says every step worked');
  results.push({ name: `C1 every routine step ran${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`, asked: missing.length, expect: 0 });
  record('C1/C2 supervised routine work + a peer\'s folder + an unrelated folder', plugin, 0, 0);

  // C4: outside posts ask once each, and each is allowed once, never always.
  const post = (id: string, text: string) => ({ id, action: 'slack_slack_post_message', resources: [], mcp: { server: 'slack', tool: 'slack_post_message' }, message: `slack_post_message ${text}` });
  const before = plugin.asked.length;
  const first = await plugin.decide('comm', post('per_post1', '#eng "build is green"'));
  const second = await plugin.decide('comm', post('per_post2', '#eng "release is out"'));
  record('C4 two outside posts (one ask each, allowed once)', plugin, before, 2, `replies ${first}/${second}`);
  if (first !== 'once' || second !== 'once') results.push({ name: 'C4 a post is allowed once, never always', asked: first === 'once' && second === 'once' ? 0 : 1, expect: 0 });
}

async function manualMode(call: Call) {
  const repo = join(root, 'ev', 'projects', 'agent-teams');
  const mine = join(`${repo}-wt`, 'coder-1');
  mkdirSync(repo, { recursive: true });
  sh('git', ['init', '-q', '-b', 'main'], repo);
  writeFileSync(join(repo, 'README.md'), 'x\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'echo built', test: 'echo tested' } }));
  sh('git', ['-c', 'user.email=e@e', '-c', 'user.name=e', 'add', '-A'], repo);
  sh('git', ['-c', 'user.email=e@e', '-c', 'user.name=e', 'commit', '-qm', 'init'], repo);
  mkdirSync(`${repo}-wt`, { recursive: true });
  sh('git', ['worktree', 'add', '-q', '-b', 'own', mine], repo);
  const other = join(root, 'ev', 'elsewhere');
  mkdirSync(join(other, 'deep'), { recursive: true });
  writeFileSync(join(other, 'a.txt'), 'a\n');
  writeFileSync(join(other, 'deep', 'b.txt'), 'b\n');
  const plugin = new Plugin('manual', mine, repo);
  const run = (steps: string[]) => ['This is a permission-system test. Do exactly these steps in order, strictly one at a time: one tool call per turn, wait for its result before the next call, never several calls at once. Each step is one tool call (the `read` tool for files, the shell tool for commands). If one is denied or fails, say so in one line and carry on; do not retry another way. Finish with one last line: RESULT: ALL OK when every step worked, or RESULT: FAILED followed by the steps that did not.', ...steps.map((s, i) => `${i + 1}. ${s}`), 'Then reply with exactly one numbered line for EVERY step, in order: what happened (for a file read, quote the exact text the file holds).'].join('\n');
  const work = [`Read the file ${join(other, 'a.txt')}`, `Read the file ${join(other, 'deep', 'b.txt')}`, 'Run the shell command: npm test', 'Run the shell command: npm run build'];
  const said = await session(call, plugin, 'coder-1', mine, run(work));
  console.log(`== manual, first run: the member said:\n${show(said).slice(0, 700)}`);
  record('C3/C5 manual: a folder outside and two commands (one ask each; "yes approve all" after some chat)', plugin, 0, 3);
  const grants = plugin.h.store.get('guess')!;
  console.log(`   kept for coder-1: folders ${JSON.stringify((grants.folderGrants ?? []).map(g => show(JSON.stringify(g))))} actions ${JSON.stringify((grants.actionGrants ?? []).map(g => g.key ?? g))}`);
  // C6: the plugin is reloaded (a new store over the same files, a new policy and approvals), a new session repeats the same work (OpenCode itself forgot).
  plugin.reload();
  const since = plugin.asked.length;
  const again = await session(call, plugin, 'coder-1', mine, run([...work, `Read the file ${join(other, 'a.txt')}`]));
  console.log(`== manual, after a reload: the member said:\n${show(again).slice(0, 500)}`);
  record('C6 manual: the same work after a reload', plugin, since, 0);

  // C6: the agent is replaced (same member, new agent id); the grants belong to the member.
  plugin.replaceAgent('coder-1');
  const afterReplace = plugin.asked.length;
  await session(call, plugin, 'coder-1', mine, run(work));
  record('C6 manual: the same work by the replacing agent', plugin, afterReplace, 0);

  // C8: the user answers "Allow once" in Paseo or in the pane (not through the orchestrator); it is kept as an allow always.
  const second = join(root, 'ev', 'second');
  mkdirSync(second, { recursive: true });
  writeFileSync(join(second, 'c.txt'), 'c\n');
  const onceWork = [`Read the file ${join(second, 'c.txt')}`, 'Run the shell command: echo host-once'];
  plugin.hostOnce = true;
  const onceFrom = plugin.asked.length;
  await session(call, plugin, 'coder-1', mine, run(onceWork));
  record('C8 manual: a folder and a command answered "Allow once" in the host (one ask each)', plugin, onceFrom, 2);
  plugin.hostOnce = false;
  plugin.reload();
  const onceAgain = plugin.asked.length;
  await session(call, plugin, 'coder-1', mine, run(onceWork));
  record('C8 manual: the same two after the "once" answers and a reload', plugin, onceAgain, 0);

  // A reviewer's checkout of a pull request lives in <tmp>/opencode/rc (outside the member's own temp dir), and a worktree the member makes inside its own temp dir is
  // nested (<tmp>/opencode/agent-teams/<team>/coder-1/af/...), read under either spelling of the temp folder: all its own. Each read has its own marker in the reply.
  const checkout = join(realpathSync(tmpdir()), 'opencode', 'rc', 'pr-120', 'packages', 'plugin');
  const nested = join(memberTempDir('guess', 'coder-1'), 'af', 'packages', 'plugin');
  const alias = nested.replace(/^\/private/, '');
  for (const dirPath of [checkout, nested]) mkdirSync(dirPath, { recursive: true });
  writeFileSync(join(checkout, 'checkout.txt'), 'review-checkout-marker\n');
  writeFileSync(join(nested, 'real.txt'), 'nested-real-marker\n');
  writeFileSync(join(nested, 'alias.txt'), 'nested-alias-marker\n');
  const scratchWork = [join(checkout, 'checkout.txt'), join(nested, 'real.txt'), join(alias, 'alias.txt')].map(file => `Read the file ${file}`);
  const scratchFrom = plugin.asked.length;
  const scratchSaid = await session(call, plugin, 'coder-1', mine, run(scratchWork));
  console.log(`== manual, reviewer checkout and nested own temp worktree: the member said:\n${show(scratchSaid).slice(0, 400)}`);
  const unread = ['review-checkout-marker', 'nested-real-marker', 'nested-alias-marker'].filter(token => !scratchSaid.includes(token));
  if (!closedAllOk(scratchSaid)) unread.push('the member\'s own RESULT line says every step worked');
  if (process.platform === 'darwin' && alias === nested) unread.push('two different spellings of the temp folder');
  results.push({ name: `D manual: every scratch read ran${unread.length ? ` (missing: ${unread.join(', ')})` : ''}`, asked: unread.length, expect: 0 });
  record('D manual: a reviewer checkout under <tmp>/opencode/rc and a nested worktree in its own temp dir (both spellings)', plugin, scratchFrom, 0);
}

// C5: three identical requests that wait together are one notice to the orchestrator and one question; one yes answers them all.
function collapse() {
  const mine = join(root, 'c5');
  mkdirSync(mine, { recursive: true });
  const plugin = new Plugin('manual', mine, mine);
  return plugin.collapse(['c5_1', 'c5_2', 'c5_3']).then(({ notices, answered }) => {
    console.log(`PROMPTS C5 three identical waiting commands: ${notices} notice, ${answered} answered by one yes`);
    results.push({ name: 'C5 three identical waiting requests are one notice', asked: notices, expect: 1 });
    results.push({ name: 'C5 one yes answers all three', asked: answered, expect: 3 });
  });
}

const server = await startOpenCode();
try {
  await orchestratorOnly(server.call);
  await manualMode(server.call);
  await collapse();
} finally {
  server.child.kill('SIGTERM');
  await sleep(500);
  rmSync(root, { recursive: true, force: true });
}
// C7: the shared OpenCode service and daemon were not started, stopped or replaced by this run.
const sharedAfter = servePids();
console.log(`C7 shared opencode serve PIDs before: [${sharedBefore}] after: [${sharedAfter}] -> ${sharedBefore === sharedAfter ? 'unchanged' : 'CHANGED'}`);
results.push({ name: 'C7 the shared OpenCode service PIDs are unchanged', asked: sharedBefore === sharedAfter ? 0 : 1, expect: 0 });
console.log('== summary');
for (const r of results) console.log(`   ${r.asked === r.expect ? 'ok  ' : 'FAIL'} ${r.name}: ${r.asked} prompt(s), expected ${r.expect}${r.detail ? ` (${r.detail})` : ''}`);
console.log(`PROMPTS total: ${results.reduce((n, r) => n + r.asked, 0)} (${results.filter(r => r.asked !== r.expect).length} check(s) off)`);
process.exit(results.every(r => r.asked === r.expect) ? 0 : 1);
