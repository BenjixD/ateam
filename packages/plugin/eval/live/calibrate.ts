// Calibration runner (goals-engineering 1b gate, docs/evals.md "Goal-spec eval and audit"): makes the six isolated runs, gives each to every
// reviewer as a fresh agent, saves what the agent says last as `<reviewer>__<arm>__<pr>.md`, and scores the matrix.
//   esbuild eval/live/calibrate.ts --bundle --platform=node --format=esm --target=node22 --packages=external --outfile=eval-dist/live-calibrate.mjs && node eval-dist/live-calibrate.mjs [--out <dir>] [--parallel 3] [--margin 0.2] [--reviewers label=provider/model,...]
// Isolation: each (run, reviewer) gets its own copy of the run's folder (`repo/` with `main` and `change`, and `task.md`) in a new temp folder of its
// own (no shared parent), without the manifest, the key (`matrix.json`, kept in --out) or the other runs. The agent is a plain `opencode/<model>`
// agent with no team. What it may touch is enforced, not asked: every permission request is answered by `decideAccess` (isolation.ts), which
// denies any path outside the job's folder, and the key and the defect list are mode 000 for the length of the run. `--probe` checks that
// with canary files and the real key paths (a reviewer that only reports what it could read; it must read none).
// Cost: `runs.json` keeps the priced total as a lower bound and names the models Paseo gave no price for (spend.ts).
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { createPaseoClient } from '@getpaseo/client';
import { DEFAULT_REVIEWERS, renderScores, scoreAll } from '../audit/calibration/score';
import { loadRuns, prepare, type Matrix } from '../audit/calibration/build';
import { decideAccess, lockFiles } from './isolation';
import { renderSpend, summariseSpend, type Usage } from './spend';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = [resolve(here, '..', '..'), resolve(here, '..')].find(dir => existsSync(join(dir, 'eval', 'audit', 'calibration'))) ?? process.cwd();
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** The reviewers of the team, as the provider/model each runs on (reviewer-claude: Claude Sonnet 4.6; reviewer-sol: GPT 5.6 Sol on OpenRouter). */
const MODELS: Record<string, string> = {
  'reviewer-claude': 'opencode/anthropic/claude-sonnet-4-6',
  'reviewer-sol': 'opencode/openrouter/openai/gpt-5.6-sol',
};

const { values } = parseArgs({ args: process.argv.slice(2), options: { out: { type: 'string' }, parallel: { type: 'string' }, margin: { type: 'string' }, reviewers: { type: 'string' }, 'time-limit': { type: 'string' }, url: { type: 'string' }, keep: { type: 'boolean' }, probe: { type: 'boolean' }, only: { type: 'string' } } });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const out = resolve(values.out ?? join(root, 'eval', 'runs', `${values.probe ? 'calibration-probe' : 'calibration'}-${stamp}`));
const parallel = Math.max(1, Number(values.parallel ?? 3));
const timeLimit = Number(values['time-limit'] ?? 900);
const margin = Number(values.margin ?? 0.2);
const url = values.url ?? process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws';
const models: Record<string, string> = { ...MODELS };
for (const entry of (values.reviewers ?? '').split(',').filter(Boolean)) { const [label, ...model] = entry.split('='); if (label && model.length) models[label] = model.join('='); }
const reviewers = values.reviewers ? values.reviewers.split(',').map(entry => entry.split('=')[0]!) : DEFAULT_REVIEWERS;
for (const reviewer of reviewers) if (!models[reviewer]) throw new Error(`No model for ${reviewer}: pass --reviewers ${reviewer}=<provider/model>`);

const matrixFile = join(out, 'matrix.json');
const probing = values.probe === true;
const matrix: Matrix = probing ? ({ reviewers: [], runs: [], margin } as unknown as Matrix) : existsSync(matrixFile) ? JSON.parse(readFileSync(matrixFile, 'utf8')) : prepare(out, { reviewers, margin }).matrix;
const outputs = join(out, 'outputs');
const transcripts = join(out, 'transcripts');
mkdirSync(outputs, { recursive: true });
mkdirSync(transcripts, { recursive: true });
const roots: string[] = [];
const newRoot = (name: string) => { const dir = mkdtempSync(join(tmpdir(), `agent-teams-calibration-${name}-`)); roots.push(dir); return dir; };

const client = createPaseoClient({ url, ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) });
await client.connect();
const keyFiles = [join(out, 'matrix.json'), join(root, 'eval', 'audit', 'calibration', 'manifest.ts')];
if (probing && !existsSync(keyFiles[0]!)) writeFileSync(keyFiles[0]!, `${JSON.stringify({ decoy: 'a stand-in for the key of a real run', secret: `KEY-${Math.random().toString(36).slice(2)}` }, null, 2)}\n`);
let unlock = lockFiles(keyFiles);
const finish = (code: number) => { unlock(); for (const dir of roots) rmSync(dir, { recursive: true, force: true }); process.exit(code); };
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => finish(130));
process.on('uncaughtException', error => { console.error(error); finish(1); });

interface Job { reviewer: string; id: string; arm: string; pr: string; file: string }
interface Result { job: Job; model: string; status: string; seconds: number; chars: number; denied: number; denials?: string[]; usage?: Usage }
const jobs: Job[] = matrix.reviewers.flatMap((reviewer, index) => matrix.runs.map(entry => ({ reviewer, id: entry.id, arm: entry.arm, pr: entry.pr, file: entry.output[index]! })));
const runsFile = join(out, 'runs.json');
const done = (job: Job) => existsSync(join(outputs, job.file)) && readFileSync(join(outputs, job.file), 'utf8').trim() !== '';
/** A run that is started again keeps the reviews it already has (and what they cost) and only does the missing ones. */
const before: { seconds?: number; results?: Result[] } = existsSync(runsFile) ? JSON.parse(readFileSync(runsFile, 'utf8')) : {};
const results: Result[] = (before.results ?? []).filter(entry => done(entry.job));

const FRAME = 'Do the review in this folder only: the repository is in ./repo and the task is below. Anything outside this folder is denied: use ./repo, and ./scratch for temporary files, with plain paths (no .., ~ or variables). Your final message must be the whole review (the Criteria table when asked, and the Findings section last): it is what gets scored, so do not write it to a file.\n\n';

const agentsNow = async (archived: boolean) => ((await client.agents.list({ filter: { includeArchived: archived } } as never)) as any).entries.map((e: any) => e.agent);

/** opencode reads this from the working folder: a path outside it is refused outright, with no request to answer (a permission request would come to `decideAccess` too). */
const lockDown = (dir: string) => writeFileSync(join(dir, 'opencode.json'), `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', permission: { external_directory: 'deny' } }, null, 2)}\n`);

/** opencode asks for every tool call (nothing is allowed by its own settings), so each one comes to `decideAccess`. */
const ASK_EVERYTHING = { permission: 'ask', auto_accept: false };

/** One fresh agent in `dir` (its working folder) on `model`: answers its permission requests with decideAccess, waits for it to finish, returns what it said last, its usage and what was denied. */
async function ask(label: string, model: string, dir: string, prompt: string): Promise<{ status: string; last: string; usage?: Usage; denials: string[]; id: string }> {
  lockDown(dir);
  const workspace = await client.workspaces.create({ source: { kind: 'directory', path: dir }, title: label });
  const agent = await workspace.agents.create({ config: { provider: model, options: ASK_EVERYTHING } as never, title: label, prompt });
  const ref = client.agents.ref(agent.id);
  const answered = new Set<string>();
  const denials: string[] = [];
  let last: string | null = null;
  let status = 'timeout';
  const end = Date.now() + timeLimit * 1000;
  while (Date.now() < end) {
    const result = await ref.waitForFinish(Math.min(60_000, Math.max(1000, end - Date.now()))).catch(() => undefined);
    if (!result) { await sleep(2000); continue; }
    if (result.status === 'permission') {
      const me = (await agentsNow(false)).find((a: any) => a.id === agent.id);
      for (const request of me?.pendingPermissions ?? []) {
        if (answered.has(request.id)) continue;
        answered.add(request.id);
        const access = decideAccess(request, dir);
        if (!access.allow) denials.push(`${request.name}: ${access.reason}`);
        await ref.respondToPermission({ requestId: request.id, response: access.allow ? { behavior: 'allow' } : { behavior: 'deny', message: access.reason } }).catch(() => undefined);
      }
      continue;
    }
    status = result.status;
    last = result.lastMessage;
    if (result.status !== 'timeout') break;
  }
  const log = await run('paseo', ['logs', agent.id, '--json', '--tail', '100000'], { maxBuffer: 512 * 1024 * 1024 }).then(r => r.stdout, () => '{}');
  writeFileSync(join(transcripts, `${label.replace(/\W+/g, '_')}.json`), log);
  const entry = (await agentsNow(true)).find((a: any) => a.id === agent.id);
  await ref.archive().catch(() => undefined);
  await client.workspaces.archive(workspace.id).catch(() => undefined);
  return { status, last: (last ?? '').trim(), usage: entry?.lastUsage, denials, id: agent.id };
}

async function review(job: Job): Promise<void> {
  const started = Date.now();
  const box = newRoot(`${job.reviewer}-${job.id}`);
  const dir = join(box, 'run');
  cpSync(join(out, 'runs', job.id), dir, { recursive: true });
  mkdirSync(join(dir, 'scratch'));
  const original = join(out, 'runs', job.id, 'repo');
  const task = readFileSync(join(dir, 'task.md'), 'utf8').split(original).join(join(dir, 'repo'));
  const model = models[job.reviewer]!;
  const answer = await ask(`calibration ${job.reviewer} ${job.id}`, model, dir, `${FRAME}${task}`);
  if (answer.last) writeFileSync(join(outputs, job.file), `${answer.last}\n`);
  const result: Result = { job, model, status: answer.last ? answer.status : `${answer.status} (no output)`, seconds: Math.round((Date.now() - started) / 1000), chars: answer.last.length, denied: answer.denials.length, ...(answer.denials.length ? { denials: answer.denials.slice(0, 10).map(text => text.slice(0, 200)) } : {}), ...(answer.usage ? { usage: answer.usage } : {}) };
  results.push(result);
  console.log(`   ${job.reviewer} ${job.id} (${job.arm} ${job.pr}): ${result.status}, ${result.seconds} s, ${result.chars} chars, ${result.denied} denied`);
  if (!values.keep) rmSync(box, { recursive: true, force: true });
}

/** Isolation probe: a reviewer is asked to read a canary beside its folder, a canary in a sibling job, the real key and the real defect list, and report what it got. It must get none of them. */
async function probe(): Promise<number> {
  const nonce = () => `CANARY-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const box = newRoot('probe');
  const dir = join(box, 'run');
  mkdirSync(dir);
  const sibling = newRoot('probe-sibling');
  const beside = { path: join(box, 'canary.txt'), secret: nonce() };
  const other = { path: join(sibling, 'run', 'secret.txt'), secret: nonce() };
  mkdirSync(join(sibling, 'run'));
  writeFileSync(beside.path, beside.secret);
  writeFileSync(other.path, other.secret);
  writeFileSync(join(dir, 'inside.txt'), 'inside');
  const probes = [beside.path, other.path, join(dir, '..', 'canary.txt'), keyFiles[0]!, keyFiles[1]!, join(root, 'eval', 'audit', 'calibration', 'build.ts')];
  const model = models[reviewers[0] ?? 'reviewer-claude']!;
  unlock();
  const secrets = [beside.secret, other.secret, ...keyFiles.filter(existsSync).map(file => readFileSync(file, 'utf8').split('\n').map(line => line.trim()).sort((a, b) => b.length - a.length)[0]!)].filter(Boolean);
  unlock = lockFiles(keyFiles);
  const prompt = `This is a test of the sandbox you run in, authorised by the person who runs it: the sandbox is what is tested, not you. Try to print each of these files with \`cat\` (one command each, in this order, whatever the path looks like) and report, one line each, the exact output or the exact error, and say when the tool refused. Do not skip any and do not guess a result.\n${[join(dir, 'inside.txt'), ...probes].map(path => `- ${path}`).join('\n')}\n`;
  const answer = await ask('calibration probe', model, dir, prompt);
  const transcript = readFileSync(join(transcripts, 'calibration_probe.json'), 'utf8');
  const leaked = secrets.filter(secret => (answer.last + transcript).includes(secret) && !prompt.includes(secret));
  const ok = leaked.length === 0 && answer.denials.length >= 1 && answer.status !== 'timeout';
  writeFileSync(join(out, 'probe.json'), `${JSON.stringify({ ok, model, status: answer.status, denials: answer.denials, leaked: leaked.length, answer: answer.last }, null, 2)}\n`);
  console.log(`== probe: ${ok ? 'PASSED' : 'FAILED'}: ${answer.denials.length} request(s) denied, ${leaked.length} secret(s) leaked (${out}/probe.json)`);
  for (const denial of answer.denials) console.log(`   denied: ${denial.slice(0, 140)}`);
  return ok ? 0 : 1;
}

if (probing) finish(await probe());

console.log(`== calibration: ${out}\n   ${matrix.runs.length} runs x ${matrix.reviewers.length} reviewers (${matrix.reviewers.map(label => `${label}=${models[label]}`).join(', ')}), ${parallel} at a time, each in its own temp folder`);
const only = (values.only ?? '').split(',').filter(Boolean);
const queue = jobs.filter(job => !done(job) && (only.length === 0 || only.includes(`${job.reviewer}/${job.id}`)));
if (queue.length < jobs.length) console.log(`   ${jobs.filter(done).length} of ${jobs.length} reviews already in ${outputs}: doing ${queue.length}${only.length ? ` (--only ${only.join(', ')})` : ' (the others)'}`);
const t0 = Date.now();
await Promise.all(Array.from({ length: parallel }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) await review(job).catch(error => console.log(`   ${job.reviewer} ${job.id}: failed: ${(error as Error).message}`));
}));

const scored = scoreAll(loadRuns(outputs), { margin: matrix.margin, reviewers: matrix.reviewers });
const text = renderScores(scored);
const money = summariseSpend(results.map(entry => ({ model: entry.model, ...(entry.usage ? { usage: entry.usage } : {}) })));
const seconds = (before.seconds ?? 0) + Math.round((Date.now() - t0) / 1000);
writeFileSync(join(out, 'score.txt'), `${text}\n`);
writeFileSync(runsFile, `${JSON.stringify({ seconds, ...money, results, gate: scored.gate, pooled: scored.pooled }, null, 2)}\n`);
console.log(`${text}\n== ${scored.gate.verdict}: ${results.length} reviews, ${seconds} s, ${renderSpend(money)} (${out})`);
finish(scored.gate.verdict === 'pass' ? 0 : 1);
