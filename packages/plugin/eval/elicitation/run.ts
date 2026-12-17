// Elicitation eval (G5 C1): simulated users with a hidden intent run a multi-turn elicitation against the orchestrator's real goal rules.
// Direct model calls through OpenRouter, no Paseo and no team: about $1-2 for 12 scenarios. See docs/evals.md "Elicitation eval".
//   npm run eval:elicitation -- [--split all|dev|heldout] [--only a,b] [--repeat 1] [--label "row label"] [--report path.md] [--budget 3]
//     [--drafter anthropic/claude-sonnet-5.5] [--user anthropic/claude-haiku-5.5] [--grader openai/gpt-6.2-sol] [--concurrency 4] [--dry]
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { drafterInput, MAX_TURNS, runEpisode, type Models } from './episode';
import { gradeEpisode } from './grade';
import { Meter, sameFamily } from './llm';
import { elicitationDir } from './root';
import { countQuestions, rowOf, summarize, TABLE_HEAD, tableRow, type Episode, type Grade, type Row, type Scenario } from './score';

const here = elicitationDir;
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    split: { type: 'string' }, only: { type: 'string' }, repeat: { type: 'string' }, label: { type: 'string' }, report: { type: 'string' }, budget: { type: 'string' },
    drafter: { type: 'string' }, user: { type: 'string' }, grader: { type: 'string' }, concurrency: { type: 'string' }, dry: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log(readFileSync(join(here, 'run.ts'), 'utf8').split('\n').slice(0, 5).join('\n'));
  process.exit(0);
}

const models: Models = { drafter: values.drafter ?? 'anthropic/claude-sonnet-5.5', user: values.user ?? 'anthropic/claude-haiku-5.5', grader: values.grader ?? 'openai/gpt-6.2-sol' };
if (sameFamily(models.grader, models.drafter)) throw new Error(`The grader (${models.grader}) must be a different model family than the drafter (${models.drafter}).`);

const split = values.split ?? 'all';
const only = values.only?.split(',');
const repeat = Number(values.repeat ?? 1);
const budget = Number(values.budget ?? 3);
const scenarios = (JSON.parse(readFileSync(join(here, 'scenarios.json'), 'utf8')) as Scenario[]).filter(s => (split === 'all' || s.split === split) && (!only || only.includes(s.id)));
if (!scenarios.length) throw new Error('No scenario matches.');

if (values.dry) {
  for (const scenario of scenarios) {
    const system = drafterInput(scenario)[0].content;
    console.log(`${scenario.id} (${scenario.split}): system prompt ${system.length} chars, ${scenario.hidden.facets.length} facets`);
  }
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const dir = join(here, 'runs', stamp);
mkdirSync(dir, { recursive: true });
const meter = new Meter();

interface Result {
  scenario: string;
  repeat: number;
  episode?: Episode;
  grade?: Grade;
  row?: Row;
  error?: string;
}
const jobs = scenarios.flatMap(scenario => Array.from({ length: repeat }, (_, index) => ({ scenario, repeat: index + 1 })));
const results: Result[] = [];
let next = 0;
let stopped = false;

async function worker(): Promise<void> {
  while (next < jobs.length) {
    const job = jobs[next++];
    if (meter.costUsd > budget) {
      stopped = true;
      results.push({ scenario: job.scenario.id, repeat: job.repeat, error: `skipped: budget $${budget} reached` });
      continue;
    }
    try {
      const episode = await runEpisode(job.scenario, models, meter);
      const grade = await gradeEpisode(job.scenario, episode, models.grader, meter);
      const row = rowOf(job.scenario, episode, grade);
      results.push({ scenario: job.scenario.id, repeat: job.repeat, episode, grade, row });
      console.log(`${job.scenario.id}#${job.repeat}: intent ${row.intent?.toFixed(2) ?? 'n/a'}, questions ${row.questionsPerTurn.join('/')}, blocked ${row.blocked.length}, agreed ${row.turnsToAgreed ?? 'no'}`);
    } catch (thrown) {
      results.push({ scenario: job.scenario.id, repeat: job.repeat, error: String(thrown) });
      console.log(`${job.scenario.id}#${job.repeat}: ERROR ${String(thrown).slice(0, 200)}`);
    }
  }
}
await Promise.all(Array.from({ length: Math.min(Number(values.concurrency ?? 4), jobs.length) }, worker));

const rows = results.flatMap(result => (result.row ? [result.row] : []));
const label = values.label ?? `run ${stamp}`;
const spend = Object.fromEntries(Object.entries(meter.roles).map(([role, usage]) => [role, { ...usage, costUsd: Number(usage.costUsd.toFixed(4)) }]));
const summaries = ['all', 'dev', 'heldout'].filter(name => name === 'all' || rows.some(row => row.split === name)).map(name => summarize(rows, name));
// The exact cost is the meter's total; a split's cost in the table is its share of the runs.
const total = meter.costUsd;
for (const summary of summaries) summary.costUsd = summary.split === 'all' ? total : (total * summary.runs) / Math.max(1, rows.length);

writeFileSync(join(dir, 'results.json'), JSON.stringify({ label, models, split, repeat, maxTurns: MAX_TURNS, totalCostUsd: Number(total.toFixed(4)), spend, stopped, summaries, results }, null, 1));
const transcript = results.map(result => {
  if (!result.episode) return `## ${result.scenario}#${result.repeat}\n\n${result.error}\n`;
  const turns = result.episode.turns.map((turn, index) => `**Orchestrator ${index + 1}** (questions ${countQuestions(turn.text)}; tools: ${turn.toolCalls.map(call => call.name).join(', ') || 'none'})\n\n${turn.text}\n\n**User:** ${turn.userReply ?? ''}${turn.agreed ? ' (agreed)' : ''}`).join('\n\n');
  return `## ${result.scenario}#${result.repeat}\n\n${turns}\n\n**Context at the end:**\n\n${result.episode.context || '(empty)'}\n\n**Grade:** ${JSON.stringify(result.grade)}\n`;
});
writeFileSync(join(dir, 'transcripts.md'), transcript.join('\n---\n\n'));

const table = [TABLE_HEAD, ...summaries.map(summary => tableRow(label, summary))].join('\n');
console.log(`\n${table}\n\nSpend: ${JSON.stringify(spend)}\nTotal $${total.toFixed(3)}${stopped ? ' (stopped at the budget)' : ''}. Results: ${dir}`);
if (values.report) {
  const path = resolve(values.report);
  if (!existsSync(path)) writeFileSync(path, `# G5 loop: per-iteration table\n\n${TABLE_HEAD}\n`);
  appendFileSync(path, `${summaries.map(summary => tableRow(label, summary)).join('\n')}\n`);
}
