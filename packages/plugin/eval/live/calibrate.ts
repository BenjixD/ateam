// Calibration runner (goals-engineering 1b gate, docs/evals.md "Goal-spec eval and audit"): makes the six isolated runs, gives each to every
// reviewer as a fresh agent, saves what the agent says last as `<reviewer>__<arm>__<pr>.md`, and scores the matrix.
//   esbuild eval/live/calibrate.ts --bundle --platform=node --format=esm --target=node22 --packages=external --outfile=eval-dist/live-calibrate.mjs && node eval-dist/live-calibrate.mjs [--out <dir>] [--parallel 3] [--margin 0.2] [--reviewers label=provider/model,...]
// Isolation: each (run, reviewer) gets its own copy of the run's folder (`repo/` with `main` and `change`, and `task.md`) in a new folder
// under the system temp dir, with nothing else in its parent: the manifest, the key (`matrix.json`, kept in --out) and the other runs are
// not in the agent's cwd or beside it. A model could still look at the rest of the disk; the task tells it not to, and the transcripts
// are kept in <out>/transcripts/ to check. The agent is a plain `opencode/<model>` agent with no team: no plugin tools.
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { createPaseoClient } from '@getpaseo/client';
import { DEFAULT_REVIEWERS, renderScores, scoreAll } from '../audit/calibration/score';
import { loadRuns, prepare, type Matrix } from '../audit/calibration/build';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = [resolve(here, '..', '..'), resolve(here, '..')].find(dir => existsSync(join(dir, 'eval', 'audit', 'calibration'))) ?? process.cwd();
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** The reviewers of the team, as the provider/model each runs on (reviewer-claude: Claude Sonnet 4.6; reviewer-sol: GPT 5.6 Sol on OpenRouter). */
const MODELS: Record<string, string> = {
  'reviewer-claude': 'opencode/anthropic/claude-sonnet-4-6',
  'reviewer-sol': 'opencode/openrouter/openai/gpt-5.6-sol',
};

const { values } = parseArgs({ args: process.argv.slice(2), options: { out: { type: 'string' }, parallel: { type: 'string' }, margin: { type: 'string' }, reviewers: { type: 'string' }, 'time-limit': { type: 'string' }, url: { type: 'string' }, keep: { type: 'boolean' } } });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const out = resolve(values.out ?? join(root, 'eval', 'runs', `calibration-${stamp}`));
const parallel = Math.max(1, Number(values.parallel ?? 3));
const timeLimit = Number(values['time-limit'] ?? 900);
const margin = Number(values.margin ?? 0.2);
const url = values.url ?? process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws';
const models: Record<string, string> = { ...MODELS };
for (const entry of (values.reviewers ?? '').split(',').filter(Boolean)) { const [label, ...model] = entry.split('='); if (label && model.length) models[label] = model.join('='); }
const reviewers = values.reviewers ? values.reviewers.split(',').map(entry => entry.split('=')[0]!) : DEFAULT_REVIEWERS;
for (const reviewer of reviewers) if (!models[reviewer]) throw new Error(`No model for ${reviewer}: pass --reviewers ${reviewer}=<provider/model>`);

const matrixFile = join(out, 'matrix.json');
const matrix: Matrix = existsSync(matrixFile) ? JSON.parse(readFileSync(matrixFile, 'utf8')) : prepare(out, { reviewers, margin }).matrix;
const outputs = join(out, 'outputs');
const transcripts = join(out, 'transcripts');
mkdirSync(outputs, { recursive: true });
mkdirSync(transcripts, { recursive: true });
const sandbox = mkdtempSync(join(tmpdir(), 'agent-teams-calibration-'));

const client = createPaseoClient({ url, ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) });
await client.connect();
console.log(`== calibration: ${out}\n   ${matrix.runs.length} runs x ${matrix.reviewers.length} reviewers (${matrix.reviewers.map(label => `${label}=${models[label]}`).join(', ')}), ${parallel} at a time, sandboxes in ${sandbox}`);

interface Job { reviewer: string; id: string; arm: string; pr: string; file: string }
const jobs: Job[] = matrix.reviewers.flatMap((reviewer, index) => matrix.runs.map(entry => ({ reviewer, id: entry.id, arm: entry.arm, pr: entry.pr, file: entry.output[index]! })));
type Result = { job: Job; status: string; seconds: number; costUsd?: number; chars: number };
const runsFile = join(out, 'runs.json');
const done = (job: Job) => existsSync(join(outputs, job.file)) && readFileSync(join(outputs, job.file), 'utf8').trim() !== '';
/** A run that is started again keeps the reviews it already has (and what they cost) and only does the missing ones. */
const before: { seconds?: number; results?: Result[] } = existsSync(runsFile) ? JSON.parse(readFileSync(runsFile, 'utf8')) : {};
const results: Result[] = (before.results ?? []).filter(entry => done(entry.job));

const FRAME = 'Do the review in this folder only: the repository is in ./repo and the task is below. Do not read anything outside this folder. Your final message must be the whole review (the Criteria table when asked, and the Findings section last): it is what gets scored, so do not write it to a file.\n\n';

const agentsNow = async (archived: boolean) => ((await client.agents.list({ filter: { includeArchived: archived } } as never)) as any).entries.map((e: any) => e.agent);

async function review(job: Job): Promise<void> {
  const started = Date.now();
  const box = join(sandbox, `${job.reviewer}-${job.id}`);
  const dir = join(box, 'run');
  cpSync(join(out, 'runs', job.id), dir, { recursive: true });
  const original = join(out, 'runs', job.id, 'repo');
  const task = readFileSync(join(dir, 'task.md'), 'utf8').split(original).join(join(dir, 'repo'));
  const workspace = await client.workspaces.create({ source: { kind: 'directory', path: dir }, title: `calibration ${job.reviewer} ${job.id}` });
  const agent = await workspace.agents.create({ config: { provider: models[job.reviewer]! } as never, title: `calibration ${job.reviewer} ${job.id}`, prompt: `${FRAME}${task}` });
  const ref = client.agents.ref(agent.id);
  const answered = new Set<string>();
  let last: string | null = null;
  let status = 'timeout';
  const end = started + timeLimit * 1000;
  while (Date.now() < end) {
    const result = await ref.waitForFinish(Math.min(60_000, Math.max(1000, end - Date.now()))).catch(() => undefined);
    if (!result) { await sleep(2000); continue; }
    if (result.status === 'permission') {
      const me = (await agentsNow(false)).find((a: any) => a.id === agent.id);
      for (const request of me?.pendingPermissions ?? []) if (!answered.has(request.id)) { answered.add(request.id); await ref.respondToPermission({ requestId: request.id, response: { behavior: 'allow' } }).catch(() => undefined); }
      continue;
    }
    status = result.status;
    last = result.lastMessage;
    if (result.status !== 'timeout') break;
  }
  const log = await run('paseo', ['logs', agent.id, '--json', '--tail', '100000'], { maxBuffer: 512 * 1024 * 1024 }).then(r => r.stdout, () => '{}');
  writeFileSync(join(transcripts, `${job.reviewer}__${job.id}.json`), log);
  const entry = (await agentsNow(true)).find((a: any) => a.id === agent.id);
  const costUsd: number | undefined = entry?.lastUsage?.totalCostUsd ?? entry?.lastUsage?.costUsd;
  const output = (last ?? '').trim();
  if (output) writeFileSync(join(outputs, job.file), `${output}\n`);
  const result = { job, status: output ? status : `${status} (no output)`, seconds: Math.round((Date.now() - started) / 1000), ...(costUsd !== undefined ? { costUsd } : {}), chars: output.length };
  results.push(result);
  console.log(`   ${job.reviewer} ${job.id} (${job.arm} ${job.pr}): ${result.status}, ${result.seconds} s, ${output.length} chars${costUsd !== undefined ? `, $${costUsd.toFixed(2)}` : ''}`);
  await ref.archive().catch(() => undefined);
  await client.workspaces.archive(workspace.id).catch(() => undefined);
  if (!values.keep) rmSync(box, { recursive: true, force: true });
}

const queue = jobs.filter(job => !done(job));
if (queue.length < jobs.length) console.log(`   ${jobs.length - queue.length} of ${jobs.length} reviews already in ${outputs}: doing the other ${queue.length}`);
const t0 = Date.now();
await Promise.all(Array.from({ length: parallel }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) await review(job).catch(error => console.log(`   ${job.reviewer} ${job.id}: failed: ${(error as Error).message}`));
}));

const scored = scoreAll(loadRuns(outputs), { margin: matrix.margin, reviewers: matrix.reviewers });
const text = renderScores(scored);
const cost = results.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
const seconds = (before.seconds ?? 0) + Math.round((Date.now() - t0) / 1000);
writeFileSync(join(out, 'score.txt'), `${text}\n`);
writeFileSync(join(out, 'runs.json'), `${JSON.stringify({ seconds, costUsd: cost, results, gate: scored.gate, pooled: scored.pooled }, null, 2)}\n`);
console.log(`${text}\n== ${scored.gate.verdict}: ${results.length} reviews, ${seconds} s, $${cost.toFixed(2)} (${out})`);
rmSync(sandbox, { recursive: true, force: true });
process.exit(scored.gate.verdict === 'pass' ? 0 : 1);
