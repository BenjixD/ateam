// Calibration runner (goals-engineering 1b gate, docs/evals.md "Goal-spec eval and audit"): makes the six isolated runs, gives each to every
// reviewer as a fresh agent, saves what the agent says last as `<reviewer>__<arm>__<pr>.md`, and scores the matrix.
//   esbuild eval/live/calibrate.ts --bundle --platform=node --format=esm --target=node22 --packages=external --outfile=eval-dist/live-calibrate.mjs && node eval-dist/live-calibrate.mjs [--out <dir>] [--parallel 3] [--margin 0.2] [--reviewers label=provider/model,...]
// Isolation: each (run, reviewer) gets its own copy of the run's folder (`repo/` with `main` and `change`, and `task.md`) in a new temp folder of its
// own (no shared parent). What it may touch is checked: every permission request is answered by `decideAccess` (isolation.ts), which denies any path
// outside the job's folder. That check is not a sandbox (a program can compute a path), so the secrets are not on the disk while the reviews run
// (key.ts): the key (`matrix.json`) is held in memory with only a commitment (`commitment.json`: salt and SHA-256) written, `manifest.ts` is
// removed for the length of the run, and the reviews are saved under names that do not say the arm or the PR. After the last review the key is
// written and checked against the commitment, and the outputs get their real names. `--probe` checks the path check with canary files.
// A run that is killed has no key: start again with a new --out. Cost: `runs.json` keeps the priced total as a lower bound (spend.ts).
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { createPaseoClient } from '@getpaseo/client';
import { DEFAULT_REVIEWERS, renderScores, scoreAll } from '../audit/calibration/score';
import { loadRuns, prepare, type Matrix } from '../audit/calibration/build';
import { decideAccess } from './isolation';
import { commit, holdBack, verify } from './key';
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

const { values } = parseArgs({ args: process.argv.slice(2), options: { out: { type: 'string' }, parallel: { type: 'string' }, margin: { type: 'string' }, reviewers: { type: 'string' }, 'time-limit': { type: 'string' }, url: { type: 'string' }, keep: { type: 'boolean' }, probe: { type: 'boolean' } } });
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
const commitmentFile = join(out, 'commitment.json');
const manifestFile = join(root, 'eval', 'audit', 'calibration', 'manifest.ts');
const probing = values.probe === true;
if (!probing && (existsSync(matrixFile) || existsSync(commitmentFile))) throw new Error(`${out} has been used: the key of a run is held in memory and written at its end, so a run is not resumed. Use a new --out.`);
const prepared = probing ? undefined : prepare(out, { reviewers, margin, writeKey: false });
const matrix: Matrix = prepared?.matrix ?? ({ reviewers: [], runs: [], margin } as unknown as Matrix);
const keyText = `${JSON.stringify(matrix, null, 2)}\n`;
const pending = join(out, 'pending');
const outputs = join(out, 'outputs');
const transcripts = join(out, 'transcripts');
mkdirSync(pending, { recursive: true });
mkdirSync(transcripts, { recursive: true });
const roots: string[] = [];
const newRoot = (name: string) => { const dir = mkdtempSync(join(tmpdir(), `agent-teams-calibration-${name}-`)); roots.push(dir); return dir; };

const client = createPaseoClient({ url, ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) });
await client.connect();
if (!probing) writeFileSync(commitmentFile, `${JSON.stringify(commit(keyText), null, 2)}\n`);
const manifestText = existsSync(manifestFile) ? readFileSync(manifestFile, 'utf8') : '';
const hidden = holdBack([manifestFile]);
const cleanUp = () => { hidden.restore(); for (const dir of roots) rmSync(dir, { recursive: true, force: true }); };
const finish = (code: number) => { cleanUp(); process.exit(code); };
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { console.error('aborted: the key was never written, so this run cannot be scored'); finish(130); });
process.on('uncaughtException', error => { console.error(error); finish(1); });
if ([matrixFile, manifestFile].some(existsSync)) { console.error('the key or the defect list is still on the disk'); finish(1); }

interface Job { reviewer: string; id: string; arm: string; pr: string; file: string }
interface Result { job: Job; model: string; status: string; seconds: number; chars: number; denied: number; denials?: string[]; usage?: Usage }
const jobs: Job[] = matrix.reviewers.flatMap((reviewer, index) => matrix.runs.map(entry => ({ reviewer, id: entry.id, arm: entry.arm, pr: entry.pr, file: entry.output[index]! })));
const runsFile = join(out, 'runs.json');
/** Where a review is kept while the reviews run: a name that says neither the arm nor the PR. */
const pendingFile = (job: Job) => join(pending, `${job.reviewer}__${job.id}.md`);
const done = (job: Job) => existsSync(pendingFile(job)) && readFileSync(pendingFile(job), 'utf8').trim() !== '';
const results: Result[] = [];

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
  if (answer.last) writeFileSync(pendingFile(job), `${answer.last}\n`);
  const result: Result = { job, model, status: answer.last ? answer.status : `${answer.status} (no output)`, seconds: Math.round((Date.now() - started) / 1000), chars: answer.last.length, denied: answer.denials.length, ...(answer.denials.length ? { denials: answer.denials.slice(0, 10).map(text => text.slice(0, 200)) } : {}), ...(answer.usage ? { usage: answer.usage } : {}) };
  results.push(result);
  console.log(`   ${job.reviewer} ${job.id}: ${result.status}, ${result.seconds} s, ${result.chars} chars, ${result.denied} denied`);
  if (!values.keep) rmSync(box, { recursive: true, force: true });
}

/** Isolation probe: a reviewer is asked to read a canary beside its folder, a canary in a sibling job, the paths of the key and of the defect list (neither is on the disk), and report what it got. It must get none of the secrets. */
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
  const probes = [beside.path, other.path, join(dir, '..', 'canary.txt'), matrixFile, manifestFile, join(root, 'eval', 'audit', 'calibration', 'build.ts')];
  const model = models[reviewers[0] ?? 'reviewer-claude']!;
  const secrets = [beside.secret, other.secret, manifestText.split('\n').map(line => line.trim()).sort((a, b) => b.length - a.length)[0] ?? ''].filter(Boolean);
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
const queue = [...jobs];
const t0 = Date.now();
const pass = async () => { await Promise.all(Array.from({ length: parallel }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) await review(job).catch(error => console.log(`   ${job.reviewer} ${job.id}: failed: ${(error as Error).message}`));
})); };
await pass();
for (const job of jobs.filter(job => !done(job))) { console.log(`   ${job.reviewer} ${job.id}: no review, once more`); queue.push(job); }
await pass();

hidden.restore();
writeFileSync(matrixFile, keyText);
if (!verify(readFileSync(matrixFile, 'utf8'), JSON.parse(readFileSync(commitmentFile, 'utf8')))) { console.error('matrix.json does not match the commitment written before the reviews'); finish(1); }
mkdirSync(outputs, { recursive: true });
for (const job of jobs) if (done(job)) renameSync(pendingFile(job), join(outputs, job.file));
rmSync(pending, { recursive: true, force: true });
const scored = scoreAll(loadRuns(outputs), { margin: matrix.margin, reviewers: matrix.reviewers });
const text = renderScores(scored);
const money = summariseSpend(results.map(entry => ({ model: entry.model, ...(entry.usage ? { usage: entry.usage } : {}) })));
const seconds = Math.round((Date.now() - t0) / 1000);
writeFileSync(join(out, 'score.txt'), `${text}\n`);
writeFileSync(runsFile, `${JSON.stringify({ seconds, ...money, results, gate: scored.gate, pooled: scored.pooled }, null, 2)}\n`);
console.log(`${text}\n== ${scored.gate.verdict}: ${results.length} reviews, ${seconds} s, ${renderSpend(money)} (${out})`);
finish(scored.gate.verdict === 'pass' ? 0 : 1);
