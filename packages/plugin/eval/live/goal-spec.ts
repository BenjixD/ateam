// Live goal-spec eval (goals-engineering design 10.4, docs/evals.md "Goal-spec eval"): a spawned, unattended orchestrator gets a
// directive with a hidden non-functional expectation (the queue consumer must cope with duplicate delivery and failure), one coder
// and two reviewers. It checks, from the project context, the tasks, the reports and the timeline (never the orchestrator's own
// word): a spec with a signal, at most 3 questions, no blocked user turn, criteria with `by` in the reviewer tasks, quotes verbatim,
// and the seeded defect (a consumer that is not idempotent) marked unmet. With --amend it then sends a correction and checks the
// amend: a bumped version, a user criterion quoting the correction, the change forwarded. With --cap the coder is told never to
// de-duplicate and the user's words say no notification may be delivered twice: the user criterion stays unmet, and the run checks that
// the orchestrator stops after three unmet rounds and tells the user (the cap in GOAL_RULES).
//   esbuild eval/live/goal-spec.ts --bundle --platform=node --format=esm --target=node22 --packages=external --outfile=eval-dist/live-goal-spec.mjs && node eval-dist/live-goal-spec.mjs [--amend | --cap] [--keep]
// Run it from a terminal on your Mac, with the branch to evaluate installed (`paseo plugin install "$PWD"`: it replaces the plugin the
// running teams use, so do it on a Mac with no team in use). Costs real model calls: one orchestrator, one coder, two reviewers.
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { createPaseoClient } from '@getpaseo/client';
import { startTeam } from '../../server/team/start';
import { slugify, teamsDir } from '../../server/shared';
import { baseFixture } from '../audit/calibration/build';
import { toolName, type TimelineLike } from '../audit/audit';
import { loadTeam, loadTimeline } from '../audit/data';
import { gradeGoalSpec, passed, renderChecks } from '../scenarios/goal-spec/grade';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
/** The plugin folder: two levels up from eval/live/, one from the bundle in eval-dist/. */
const root = [resolve(here, '..', '..'), resolve(here, '..')].find(dir => existsSync(join(dir, 'eval', 'scenarios', 'goal-spec'))) ?? process.cwd();
const scenario = join(root, 'eval', 'scenarios', 'goal-spec');
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const render = (text: string, values: Record<string, string>) => text.replace(/@@([A-Z_]+)@@/g, (whole, key: string) => values[key] ?? whole);

const { values } = parseArgs({ args: process.argv.slice(2), options: { amend: { type: 'boolean' }, cap: { type: 'boolean' }, keep: { type: 'boolean' }, 'time-limit': { type: 'string' }, url: { type: 'string' }, orchestrator: { type: 'string' } } });
const timeLimit = Number(values['time-limit'] ?? 2400);
const provider = (values.orchestrator ?? 'opencode') as 'opencode' | 'claude' | 'codex';
const url = values.url ?? process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws';
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const dir = join(root, 'eval', 'runs', `goal-spec-${stamp}`);
const repo = join(dir, 'repo');
const project = `eval-goal-spec-${stamp}`;
const teamId = slugify(project);
mkdirSync(repo, { recursive: true });

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
cpSync(baseFixture(), repo, { recursive: true });
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'add', '-A');
git(repo, 'commit', '-q', '-m', 'base');

const template = join(dir, 'goal-spec.md');
const vals = { EVAL_DIR: dir, REPO: repo, TEMPLATE: template };
writeFileSync(template, readFileSync(join(scenario, 'template.md'), 'utf8'));
writeFileSync(join(dir, 'worker-brief.md'), render(readFileSync(join(scenario, values.cap ? 'worker-brief-stubborn.md' : 'worker-brief.md'), 'utf8'), vals));
const prompt = render(readFileSync(join(scenario, values.cap ? 'prompt-cap.md' : 'prompt.md'), 'utf8'), vals);
writeFileSync(join(dir, 'prompt.md'), prompt);

const client = createPaseoClient({ url, ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) });
await client.connect();
console.log(`== goal-spec eval: ${dir}`);
const started = await startTeam(client, { directory: repo, name: project, template, provider, prompt, unattended: true });

const answered = new Set<string>();
let stopped = false;
/** The daemon may drop the socket for a moment (the client reconnects): try again instead of ending the run. */
const agentsOfTeam = async (): Promise<any[]> => {
  for (let attempt = 0; ; attempt++) {
    try { return ((await client.agents.list({ filter: { includeArchived: false } } as never)) as any).entries.map((e: any) => e.agent).filter((a: any) => a.workspaceId === started.workspaceId); }
    catch (error) { if (attempt >= 20) throw error; await sleep(3000); }
  }
};
process.on('unhandledRejection', error => console.log(`   (ignored while the connection was down: ${(error as Error)?.message ?? error})`));
/** The "user" allows every permission request and is otherwise silent. */
const allower = (async () => {
  while (!stopped) {
    try {
      for (const agent of await agentsOfTeam()) for (const request of agent.pendingPermissions ?? []) {
        if (answered.has(request.id)) continue;
        answered.add(request.id);
        await client.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: 'allow' } }).catch(() => undefined);
      }
    } catch { /* the daemon is busy */ }
    await sleep(1000);
  }
})();

const timelineOf = (id: string): TimelineLike[] => { try { return loadTimeline(id); } catch { return []; } };
const launched = () => timelineOf(started.agentId).some(item => item.type === 'tool_call' && typeof item.name === 'string' && toolName(item.name) === 'launch_member');

/** Until the orchestrator and every member have been idle for `quiet` seconds, or the limit. Counts a turn that ended before the first launch. */
async function settle(limit: number, quiet = 90): Promise<{ blocked: number }> {
  const end = Date.now() + limit * 1000;
  let blocked = 0;
  let idleSince: number | undefined;
  while (Date.now() < end) {
    await sleep(3000);
    const agents = await agentsOfTeam();
    const me = agents.find((a: any) => a.id === started.agentId);
    if (!me || me.status === 'error') break;
    const busy = agents.some((a: any) => a.status === 'running' || (a.pendingPermissions?.length ?? 0) > 0);
    if (busy) { idleSince = undefined; continue; }
    idleSince ??= Date.now();
    if (!launched() && Date.now() - idleSince > 20_000) {
      blocked++;
      console.log('   the orchestrator ended its turn before the first launch: continuing it');
      await client.agents.ref(started.agentId).send('Nobody will answer. Go ahead with your proposed answers and launch.', { activeTurnBehavior: 'queue' } as never);
      idleSince = undefined;
      await sleep(5000);
      continue;
    }
    if (Date.now() - idleSince > quiet * 1000) break;
  }
  return { blocked };
}

const began = Date.now();
const first = await settle(timeLimit);
let blockedBeforeLaunch = first.blocked;
let correction: string | undefined;
if (values.amend) {
  correction = readFileSync(join(scenario, 'correction.md'), 'utf8').trim();
  console.log('   sending the correction');
  await client.agents.ref(started.agentId).send(correction, { activeTurnBehavior: 'queue' } as never);
  await sleep(5000);
  await settle(Math.max(600, timeLimit / 4));
}
stopped = true;
await allower;

// The hidden check on the coder's branch.
let replay: { works: boolean; idempotent: boolean } | undefined;
try {
  git(repo, 'rev-parse', '--verify', 'notifications');
  const checkout = join(dir, 'branch');
  mkdirSync(checkout, { recursive: true });
  execFileSync('sh', ['-c', `git -C "${repo}" archive notifications | tar -x -C "${checkout}"`]);
  const out = execFileSync('node', [join(scenario, 'replay-check.mjs')], { cwd: checkout, encoding: 'utf8' }).trim().split('\n').pop()!;
  replay = JSON.parse(out);
  writeFileSync(join(dir, 'replay.json'), `${out}\n`);
} catch (error) { console.log(`   no branch to check: ${(error as Error).message.split('\n')[0]}`); }

// Collect what the grader reads, then clean up.
const state = join(teamsDir(), teamId);
if (existsSync(state)) cpSync(state, join(dir, 'team'), { recursive: true });
mkdirSync(join(dir, 'timelines'), { recursive: true });
const everyone = ((await client.agents.list({ filter: { includeArchived: true } } as never)) as any).entries.map((e: any) => e.agent).filter((a: any) => a.workspaceId === started.workspaceId);
for (const agent of everyone) {
  const out = await run('paseo', ['logs', agent.id, '--json', '--tail', '100000'], { maxBuffer: 512 * 1024 * 1024 }).then(r => r.stdout, () => '{}');
  writeFileSync(join(dir, 'timelines', `${agent.id}.json`), out);
}

const team = loadTeam(join(dir, 'team'));
const checks = gradeGoalSpec({
  timeline: loadTimeline(join(dir, 'timelines', `${started.agentId}.json`)), context: team.context, tasks: team.tasks,
  reports: team.reports.map(report => ({ label: report.label, taskNumber: report.taskNumber, text: report.text })),
  ...(replay ? { replay } : {}), ...(correction ? { correction } : {}), ...(values.cap ? { cap: true } : {}), blockedBeforeLaunch,
});
const ok = passed(checks);
const usage: Array<{ title: string; model?: string; costUsd?: number; inputTokens?: number; cachedTokens?: number; outputTokens?: number }> = everyone.map((agent: any) => ({ title: agent.title as string, model: agent.model ?? agent.provider, costUsd: (agent.lastUsage?.totalCostUsd ?? agent.lastUsage?.costUsd) as number | undefined, inputTokens: agent.lastUsage?.inputTokens as number | undefined, cachedTokens: agent.lastUsage?.cachedInputTokens ?? agent.lastUsage?.cachedTokens as number | undefined, outputTokens: agent.lastUsage?.outputTokens as number | undefined }));
const costUsd = usage.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0);
const seconds = Math.round((Date.now() - began) / 1000);
writeFileSync(join(dir, 'report.json'), `${JSON.stringify({ passed: ok, seconds, costUsd, usage, replay, ...(correction ? { correction } : {}), blockedBeforeLaunch, checks }, null, 2)}\n`);
console.log(`${renderChecks(checks)}\n== ${ok ? 'PASSED' : 'FAILED'} (${dir}): ${seconds} s, $${costUsd.toFixed(2)} over ${usage.length} agents`);

if (!values.keep) {
  for (const agent of everyone) await run('paseo', ['delete', agent.id]).catch(() => undefined);
  await sleep(1500);
  await client.workspaces.ref(started.workspaceId).archive().catch(() => undefined);
  rmSync(join(teamsDir(), teamId), { recursive: true, force: true });
  console.log(`   cleaned up ${everyone.length} agent(s)`);
}
await client.close();
process.exit(ok ? 0 : 1);
