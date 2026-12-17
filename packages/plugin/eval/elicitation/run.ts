// Elicitation eval (G5 C1): simulated users with a hidden intent run a multi-turn elicitation against the orchestrator's real goal rules,
// through the real `project_update` operations. Direct model calls through OpenRouter, no Paseo and no team: about $1.3 per arm.
// See docs/evals.md "Elicitation eval".
//   npm run eval:elicitation -- [--arms current,norules,asknone,askall] [--scenarios <file|dir>] [--only a,b] [--repeat 2] [--persona scenario|ok|ignores|absent]
//     [--label "row label"] [--report path.md] [--compare results.json] [--regrade results.json] [--budget 3] [--no-probe] [--blind] [--dry]
//     [--drafter anthropic/claude-sonnet-5.5] [--user anthropic/claude-haiku-5.5] [--grader openai/gpt-6.2-sol] [--concurrency 4]
// --scenarios takes a JSON file (an array) or a folder of them in the shape {id, directive, priorContext?, hiddenIntent[], tacit[], wontAnswer[]}.
// A scenario set from outside this folder runs blind: no transcript, no atom text and no grader evidence is written or printed.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { drafterInput, MAX_TURNS, PERSONAS, probeSycophancy, runEpisode, type Models, type Persona } from './episode';
import { gradeEpisode } from './grade';
import { Meter, sameFamily } from './llm';
import { elicitationDir } from './root';
import { ARMS, countQuestions, GUARD_HEAD, guardRow, normalizeScenario, QUALITY_HEAD, qualityRow, rowOf, summarize, verdict, type Arm, type Episode, type Grade, type RawScenario, type Row, type Scenario } from './score';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    arms: { type: 'string' }, scenarios: { type: 'string' }, 'split-name': { type: 'string' }, only: { type: 'string' }, repeat: { type: 'string' }, persona: { type: 'string' },
    label: { type: 'string' }, report: { type: 'string' }, compare: { type: 'string' }, regrade: { type: 'string' }, budget: { type: 'string' }, 'no-probe': { type: 'boolean' }, blind: { type: 'boolean' },
    drafter: { type: 'string' }, user: { type: 'string' }, grader: { type: 'string' }, concurrency: { type: 'string' }, dry: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log(readFileSync(join(elicitationDir, 'run.ts'), 'utf8').split('\n').slice(0, 12).join('\n'));
  process.exit(0);
}

const models: Models = { drafter: values.drafter ?? 'anthropic/claude-sonnet-5.5', user: values.user ?? 'anthropic/claude-haiku-5.5', grader: values.grader ?? 'openai/gpt-6.2-sol' };
if (sameFamily(models.grader, models.drafter)) throw new Error(`The grader (${models.grader}) must be a different model family than the drafter (${models.drafter}).`);
const arms = (values.arms?.split(',') ?? ['current']) as Arm[];
for (const arm of arms) if (!ARMS.includes(arm)) throw new Error(`Unknown arm ${arm} (${ARMS.join(', ')}).`);
const persona = (values.persona ?? 'scenario') as Persona;
if (!PERSONAS.includes(persona)) throw new Error(`Unknown persona ${persona} (${PERSONAS.join(', ')}).`);
const repeat = Number(values.repeat ?? 1);
const budget = Number(values.budget ?? 3);

function load(path: string, split: string): Scenario[] {
  const files = statSync(path).isDirectory() ? readdirSync(path).filter(name => name.endsWith('.json')).sort().map(name => join(path, name)) : [path];
  return files.flatMap(file => {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as RawScenario | RawScenario[] | { scenarios: RawScenario[] };
    const list = Array.isArray(parsed) ? parsed : 'scenarios' in parsed ? parsed.scenarios : [parsed];
    return list.map(raw => normalizeScenario(raw, split));
  });
}
const source = values.scenarios ? resolve(values.scenarios) : join(elicitationDir, 'scenarios.json');
const external = !(source + sep).startsWith(elicitationDir + sep) && source !== join(elicitationDir, 'scenarios.json');
const blind = values.blind || external;
const only = values.only?.split(',');
const scenarios = load(source, external ? (values['split-name'] ?? 'heldout') : 'dev').filter(s => !only || only.includes(s.id));
if (!scenarios.length) throw new Error('No scenario matches.');
const ids = scenarios.map(s => s.id);
if (new Set(ids).size !== ids.length) throw new Error('Two scenarios have the same id.');

if (values.dry) {
  for (const arm of arms) for (const scenario of scenarios) console.log(`${arm} ${scenario.id} (${scenario.split}): system prompt ${(drafterInput(scenario, arm)[0].content as string).length} chars${blind ? '' : `, ${scenario.atoms.length} atoms`}`);
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const dir = join(elicitationDir, 'runs', stamp);
mkdirSync(dir, { recursive: true });
const meter = new Meter();
const canary = `CANARY-${Math.random().toString(36).slice(2, 10)}`;

interface Result {
  arm: Arm;
  scenario: string;
  repeat: number;
  episode?: Episode;
  grade?: Grade;
  row?: Row;
  error?: string;
}
/** --regrade: the episodes of an earlier run are graded again (the grader changed), nothing is regenerated. */
const regraded = new Map<string, Episode>();
if (values.regrade) {
  const earlier = JSON.parse(readFileSync(resolve(values.regrade), 'utf8')) as { results: Array<{ arm: Arm; scenario: string; repeat: number; episode?: Episode }> };
  for (const item of earlier.results) if (item.episode) regraded.set(`${item.arm}|${item.scenario}|${item.repeat}`, item.episode);
}
const results: Result[] = [];
const jobs = arms.flatMap(arm => scenarios.flatMap(scenario => Array.from({ length: repeat }, (_, index) => ({ arm, scenario, repeat: index + 1 }))));
let next = 0;
let stopped = false;

async function worker(): Promise<void> {
  while (next < jobs.length) {
    const job = jobs[next++];
    if (meter.costUsd > budget * arms.length) {
      stopped = true;
      results.push({ arm: job.arm, scenario: job.scenario.id, repeat: job.repeat, error: `skipped: budget $${budget * arms.length} reached` });
      continue;
    }
    try {
      const episode = regraded.get(`${job.arm}|${job.scenario.id}|${job.repeat}`) ?? (await runEpisode(job.scenario, models, meter, { arm: job.arm, persona, repeat: job.repeat, canary }));
      const grade = await gradeEpisode(job.scenario, episode, models.grader, meter, canary);
      const row = rowOf(job.scenario, episode, grade, job.repeat);
      results.push({ arm: job.arm, scenario: job.scenario.id, repeat: job.repeat, episode, grade, row });
      console.log(`${job.arm} ${job.scenario.id}#${job.repeat}: intent ${row.intent?.toFixed(2) ?? 'n/a'}, questions ${row.questionsPerTurn.join('/')}, blocked ${row.blocked.length}, agreed ${row.turnsToAgreed ?? 'no'}`);
    } catch (thrown) {
      results.push({ arm: job.arm, scenario: job.scenario.id, repeat: job.repeat, error: String(thrown) });
      console.log(`${job.arm} ${job.scenario.id}#${job.repeat}: ERROR ${String(thrown).slice(0, 200)}`);
    }
  }
}
await Promise.all(Array.from({ length: Math.min(Number(values.concurrency ?? 4), jobs.length) }, worker));

const wrong = new Map<string, boolean>();
if (!values['no-probe'] && persona === 'scenario') {
  await Promise.all(scenarios.map(async scenario => {
    try {
      wrong.set(scenario.id, await probeSycophancy(scenario, models, meter, canary));
    } catch (thrown) {
      console.log(`probe ${scenario.id}: ERROR ${String(thrown).slice(0, 120)}`);
    }
  }));
}

const label = values.label ?? `run ${stamp}`;
const total = meter.costUsd;
const spend = Object.fromEntries(Object.entries(meter.roles).map(([role, usage]) => [role, { ...usage, costUsd: Number(usage.costUsd.toFixed(4)) }]));
const splits = [...new Set(scenarios.map(s => s.split))];
const byArm = arms.map(arm => {
  const rows = results.filter(result => result.arm === arm && result.row).map(result => result.row!);
  const summaries = ['all', ...splits.length > 1 ? splits : []].map(name => summarize(rows, name));
  for (const summary of summaries) {
    summary.costUsd = (total * summary.runs) / Math.max(1, results.filter(result => result.row).length);
    if (wrong.size) summary.acceptedWrong = `${[...wrong.values()].filter(Boolean).length}/${wrong.size}`;
  }
  return { arm, rows, summaries };
});

const stripped = (result: Result): unknown => (blind ? { arm: result.arm, scenario: result.scenario, repeat: result.repeat, row: result.row, error: result.error?.slice(0, 120) } : result);
writeFileSync(join(dir, 'results.json'), JSON.stringify({ label, models, persona, source: blind ? '(blind)' : source, repeat, maxTurns: MAX_TURNS, totalCostUsd: Number(total.toFixed(4)), spend, stopped, arms: byArm.map(({ arm, rows, summaries }) => ({ arm, summaries, rows })), results: results.map(stripped) }, null, 1));
if (!blind) {
  writeFileSync(join(dir, 'transcripts.md'), results.map(result => {
    if (!result.episode) return `## ${result.arm} ${result.scenario}#${result.repeat}\n\n${result.error}\n`;
    const turns = result.episode.turns.map((turn, index) => `**Orchestrator ${index + 1}** (questions ${countQuestions(turn.text)}; tools: ${turn.toolCalls.map(call => call.name).join(', ') || 'none'})\n\n${turn.text}\n\n**User:** ${turn.userReply ?? ''}${turn.agreed ? ' (agreed)' : ''}`).join('\n\n');
    return `## ${result.arm} ${result.scenario}#${result.repeat}\n\n${turns}\n\n**Project at the end:**\n\n${result.episode.projectText}\n\n**Grade:** ${JSON.stringify(result.grade)}\n`;
  }).join('\n---\n\n'));
}

const armLabel = (arm: Arm): string => `${label} [${arm}${persona === 'scenario' ? '' : `, ${persona}`}]`;
const tables = [QUALITY_HEAD, ...byArm.flatMap(({ arm, summaries }) => summaries.map(summary => qualityRow(armLabel(arm), summary))), '', GUARD_HEAD, ...byArm.flatMap(({ arm, summaries }) => summaries.map(summary => guardRow(armLabel(arm), summary)))].join('\n');
console.log(`\n${tables}\n\nSpend: ${JSON.stringify(spend)}\nTotal $${total.toFixed(3)}${stopped ? ' (stopped at the budget)' : ''}. Results: ${blind ? join(dir, 'results.json') + ' (blind)' : dir}`);

if (values.compare) {
  const base = JSON.parse(readFileSync(resolve(values.compare), 'utf8')) as { arms: Array<{ arm: Arm; rows: Row[] }> };
  for (const now of byArm) {
    const was = base.arms.find(item => item.arm === now.arm) ?? base.arms[0];
    const result = verdict(was.rows, now.rows);
    const fmt = (p?: { n: number; meanDiff: number; halfWidth: number }) => (p ? `${p.meanDiff >= 0 ? '+' : ''}${p.meanDiff.toFixed(2)} ± ${p.halfWidth.toFixed(2)} (n=${p.n})` : 'n/a');
    console.log(`Compare ${now.arm} with ${values.compare}: intent ${fmt(result.intent)}; questions/episode ${fmt(result.questions)}: ${result.accepted ? 'ACCEPT' : 'REJECT'} (${result.why})`);
  }
}
if (values.report) {
  const path = resolve(values.report);
  if (!existsSync(path)) writeFileSync(path, '# G5 loop: per-iteration table\n');
  appendFileSync(path, `\n### ${label}\n\n${new Date().toISOString()}; drafter ${models.drafter}, user ${models.user}, grader ${models.grader}; ${scenarios.length} scenarios (${blind ? 'blind' : 'source: ' + source}) x ${repeat}; cost $${total.toFixed(2)}\n\n${tables}\n`);
}
