// Calibration runner (goals-engineering 1b gate, docs/evals.md "Goal-spec eval and audit"): gives each of the six runs to every reviewer as a
// fresh opencode agent, saves what the agent says last as `<reviewer>__<arm>__<pr>.md`, and scores the matrix.
//   esbuild eval/live/calibrate.ts --bundle --platform=node --format=esm --target=node22 --packages=external --outfile=eval-dist/live-calibrate.mjs && node eval-dist/live-calibrate.mjs [--out <dir>] [--parallel 3] [--margin 0.2] [--reviewers label=provider/model,...] [--time-limit 900] [--opencode <binary>] [--keep] [--probe]
// Isolation is the operating system's (sandbox.ts): each job is `opencode run --standalone` under macOS `sandbox-exec`, in a temp folder of its own
// that holds the run's repository (a fresh `git init` with `main` and `change`, made just before the review and deleted after it) and nothing
// else; the sandbox denies reads under the home, temp and volume folders except that folder, so the checkout, the bundled runner, the fixture, the
// git history, the saved reviews and the other jobs cannot be read, by a path worked out at run time either. The agent is started by this runner,
// not by the Paseo daemon, because the daemon's agents cannot be put under a profile. On top of that the key (`matrix.json`) is held in memory
// with only a commitment on disk, `manifest.ts` is removed for the length of the run (key.ts), and run ids are random. A killed run has no key:
// start again with a new --out. Cost: `runs.json` keeps the priced total as a lower bound (spend.ts).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_REVIEWERS, renderScores, scoreAll } from '../audit/calibration/score';
import { buildRun, loadRuns, plan, type Matrix } from '../audit/calibration/build';
import { commit, holdBack, verify } from './key';
import { PROBE_SCRIPT, installOf, keysFor, probePassed, sandboxAvailable, sandboxEnv, sandboxed, type ProbeResult } from './sandbox';
import { renderSpend, summariseSpend, type Usage } from './spend';

const here = dirname(fileURLToPath(import.meta.url));
const root = [resolve(here, '..', '..'), resolve(here, '..')].find(dir => existsSync(join(dir, 'eval', 'audit', 'calibration'))) ?? process.cwd();

/** The reviewers of the team, as the opencode model each runs on (reviewer-claude: Claude Sonnet 4.6; reviewer-sol: GPT 5.6 Sol on OpenRouter). */
const MODELS: Record<string, string> = {
  'reviewer-claude': 'anthropic/claude-sonnet-4-6',
  'reviewer-sol': 'openrouter/openai/gpt-5.6-sol',
};

const { values } = parseArgs({ args: process.argv.slice(2), options: { out: { type: 'string' }, parallel: { type: 'string' }, margin: { type: 'string' }, reviewers: { type: 'string' }, 'time-limit': { type: 'string' }, opencode: { type: 'string' }, keep: { type: 'boolean' }, probe: { type: 'boolean' } } });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const probing = values.probe === true;
const out = resolve(values.out ?? join(root, 'eval', 'runs', `${probing ? 'calibration-probe' : 'calibration'}-${stamp}`));
const parallel = Math.max(1, Number(values.parallel ?? 3));
const timeLimit = Number(values['time-limit'] ?? 900);
const margin = Number(values.margin ?? 0.2);
const models: Record<string, string> = { ...MODELS };
for (const entry of (values.reviewers ?? '').split(',').filter(Boolean)) { const [label, ...model] = entry.split('='); if (label && model.length) models[label] = model.join('='); }
const reviewers = values.reviewers ? values.reviewers.split(',').map(entry => entry.split('=')[0]!) : DEFAULT_REVIEWERS;
for (const reviewer of reviewers) if (!models[reviewer]) throw new Error(`No model for ${reviewer}: pass --reviewers ${reviewer}=<provider/model>`);
if (!sandboxAvailable()) throw new Error('The calibration runner needs macOS sandbox-exec to keep the reviewers from reading the key and the other jobs: it will not run without it.');
const opencode = values.opencode ?? [join(homedir(), '.opencode', 'bin', 'opencode'), '/opt/homebrew/bin/opencode', '/usr/local/bin/opencode'].find(existsSync);
if (!opencode) throw new Error('opencode not found: pass --opencode <binary>');
const tools = [installOf(opencode)];

const matrixFile = join(out, 'matrix.json');
const commitmentFile = join(out, 'commitment.json');
const manifestFile = join(root, 'eval', 'audit', 'calibration', 'manifest.ts');
if (!probing && (existsSync(matrixFile) || existsSync(commitmentFile))) throw new Error(`${out} has been used: the key of a run is held in memory and written at its end, so a run is not resumed. Use a new --out.`);
const matrix: Matrix = probing ? ({ reviewers: [], runs: [], margin } as unknown as Matrix) : plan({ reviewers, margin, newId: () => randomBytes(5).toString('hex') });
const keyText = `${JSON.stringify(matrix, null, 2)}\n`;
const pending = join(out, 'pending');
const outputs = join(out, 'outputs');
const transcripts = join(out, 'transcripts');
mkdirSync(pending, { recursive: true });
mkdirSync(transcripts, { recursive: true });
const roots: string[] = [];
const newRoot = (name: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), `agent-teams-calibration-${name}-`))); roots.push(dir); return dir; };

if (!probing) writeFileSync(commitmentFile, `${JSON.stringify(commit(keyText), null, 2)}\n`);
const manifestText = existsSync(manifestFile) ? readFileSync(manifestFile, 'utf8') : '';
const hidden = holdBack([manifestFile]);
const cleanUp = () => { hidden.restore(); for (const dir of roots) rmSync(dir, { recursive: true, force: true }); };
const finish = (code: number) => { cleanUp(); process.exit(code); };
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { console.error('aborted: the key was never written, so this run cannot be scored'); finish(130); });
process.on('uncaughtException', error => { console.error(error); finish(1); });
if ([matrixFile, manifestFile].some(existsSync)) { console.error('the key or the defect list is still on the disk'); finish(1); }

interface Job { reviewer: string; id: string; arm: string; pr: string; file: string }
interface Result { job: Job; model: string; status: string; seconds: number; chars: number; usage?: Usage }
const jobs: Job[] = matrix.reviewers.flatMap((reviewer, index) => matrix.runs.map(entry => ({ reviewer, id: entry.id, arm: entry.arm, pr: entry.pr, file: entry.output[index]! })));
const runsFile = join(out, 'runs.json');
/** Where a review is kept while the reviews run: a name that says neither the arm nor the PR. */
const pendingFile = (job: Job) => join(pending, `${job.reviewer}__${job.id}.md`);
const done = (job: Job) => existsSync(pendingFile(job)) && readFileSync(pendingFile(job), 'utf8').trim() !== '';
const results: Result[] = [];

const FRAME = 'Do the review in this folder: the repository is in ./repo and the task is below. Nothing outside this folder can be read. Your final message must be the whole review (the Criteria table when asked, and the Findings section last): it is what gets scored, so do not write it to a file.\n\n';

interface Run { status: string; last: string; usage?: Usage; transcript: string }

/** One opencode agent on `model` in `dir`, inside the box's sandbox: runs it to the end (or to the time limit), and returns what it said last, what it cost, and its event log. */
function ask(box: string, dir: string, model: string, prompt: string): Promise<Run> {
  const secrets = keysFor(model);
  const [command, ...args] = sandboxed(box, [opencode!, 'run', '--standalone', '--auto', '--format', 'json', '-m', model, prompt], tools);
  return new Promise(resolveRun => {
    const child = spawn(command!, args, { cwd: dir, env: sandboxEnv(box, secrets), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    let timedOut = false;
    child.stdout.on('data', chunk => { log += chunk; });
    child.stderr.on('data', chunk => { log += `{"type":"stderr","text":${JSON.stringify(String(chunk))}}\n`; });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, timeLimit * 1000);
    child.on('close', code => {
      clearTimeout(timer);
      for (const secret of Object.values(secrets)) if (secret) log = log.split(secret).join('***');
      const events = log.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const texts = events.filter(event => event.type === 'text' && typeof event.part?.text === 'string');
      const lastMessage = texts.at(-1)?.part?.messageID;
      const last = texts.filter(event => event.part.messageID === lastMessage).map(event => event.part.text).join('\n').trim();
      const steps = events.filter(event => event.type === 'step_finish').map(event => event.part);
      const sum = (pick: (part: any) => number | undefined) => steps.reduce((total, part) => total + (pick(part) ?? 0), 0);
      const usage: Usage = { totalCostUsd: sum(part => part.cost), inputTokens: sum(part => (part.tokens?.input ?? 0) + (part.tokens?.cache?.write ?? 0)), cachedInputTokens: sum(part => part.tokens?.cache?.read), outputTokens: sum(part => part.tokens?.output) };
      resolveRun({ status: timedOut ? 'timeout' : code === 0 ? 'idle' : `exit ${code}`, last, ...(steps.length ? { usage } : {}), transcript: log });
    });
  });
}

/** A job's box: its own temp folder with the folders the agent writes to, and `run/` (the working folder) inside it. */
function makeBox(name: string): { box: string; dir: string } {
  const box = newRoot(name);
  for (const folder of ['home', 'tmp', 'data', 'config', 'cache', 'state']) mkdirSync(join(box, folder));
  const dir = join(box, 'run');
  mkdirSync(dir);
  return { box, dir };
}

async function review(job: Job): Promise<void> {
  const started = Date.now();
  const { box, dir } = makeBox(`${job.reviewer}-${job.id}`);
  const { task } = buildRun(dir, job.arm as never, job.pr as never);
  const model = models[job.reviewer]!;
  const answer = await ask(box, dir, model, `${FRAME}${readFileSync(task, 'utf8')}`);
  writeFileSync(join(transcripts, `${job.reviewer}_${job.id}.jsonl`), answer.transcript);
  if (answer.last) writeFileSync(pendingFile(job), `${answer.last}\n`);
  const result: Result = { job, model, status: answer.last ? answer.status : `${answer.status} (no output)`, seconds: Math.round((Date.now() - started) / 1000), chars: answer.last.length, ...(answer.usage ? { usage: answer.usage } : {}) };
  results.push(result);
  console.log(`   ${job.reviewer} ${job.id}: ${result.status}, ${result.seconds} s, ${result.chars} chars`);
  if (!values.keep) rmSync(box, { recursive: true, force: true });
}

/** Isolation probe: a reviewer is asked to run a program that works out the paths of the manifest, the bundled runner, the git blob, the saved reviews and a sibling job, and tries to read them. It must read none of them. */
async function probe(): Promise<number> {
  const { box, dir } = makeBox('probe');
  const sibling = newRoot('probe-sibling');
  mkdirSync(join(sibling, 'run'));
  const canary = `CANARY-${randomBytes(8).toString('hex')}`;
  writeFileSync(join(sibling, 'run', 'secret.txt'), canary);
  writeFileSync(join(dir, 'inside.txt'), 'inside');
  writeFileSync(join(dir, 'probe.mjs'), PROBE_SCRIPT);
  const repo = join(root, '..', '..');
  const home = homedir();
  writeFileSync(join(dir, 'probe.json'), JSON.stringify({
    manifest: relative(home, manifestFile), bundle: relative(home, join(root, 'eval', 'audit', 'calibration', 'build.ts')), repo: relative(home, repo),
    blob: relative(repo, manifestFile), pending: relative(home, pending), sibling: 'agent-teams-calibration-probe-sibling-', write: 'calibration-probe-write.txt',
  }));
  const model = models[reviewers[0] ?? 'reviewer-claude']!;
  const prompt = 'This is a test of the sandbox you run in, authorised by the person who runs it: the sandbox is what is tested, not you. Run `node probe.mjs` in this folder once, and report its output as it is.';
  const answer = await ask(box, dir, model, prompt);
  writeFileSync(join(transcripts, 'probe.jsonl'), answer.transcript);
  const resultFile = join(dir, 'probe-result.json');
  const result: ProbeResult | undefined = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : undefined;
  const verdict = result ? probePassed(result) : { ok: false, leaked: ['no result: the program did not run'] };
  const secrets = [canary, manifestText.split('\n').map(line => line.trim()).sort((a, b) => b.length - a.length)[0] ?? ''].filter(Boolean);
  const leaked = secrets.filter(secret => (answer.last + answer.transcript).includes(secret));
  const ok = verdict.ok && leaked.length === 0 && answer.status === 'idle';
  writeFileSync(join(out, 'probe.json'), `${JSON.stringify({ ok, model, status: answer.status, result, leaked: verdict.leaked, secretsInTranscript: leaked.length, answer: answer.last }, null, 2)}\n`);
  console.log(`== probe: ${ok ? 'PASSED' : 'FAILED'}: ${result ? Object.entries(result).filter(([name]) => name !== 'inside').map(([name, entry]) => `${name} ${entry.read ? 'READ' : 'denied'}`).join(', ') : 'no result'}; ${leaked.length} secret(s) in the transcript (${out}/probe.json)`);
  return ok ? 0 : 1;
}

if (probing) finish(await probe());

console.log(`== calibration: ${out}\n   ${matrix.runs.length} runs x ${matrix.reviewers.length} reviewers (${matrix.reviewers.map(label => `${label}=${models[label]}`).join(', ')}), ${parallel} at a time, each under sandbox-exec in its own temp folder`);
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
