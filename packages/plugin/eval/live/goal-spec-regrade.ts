// Grades a saved goal-spec run again, with the current grader: node eval-dist/goal-spec-regrade.mjs <eval/runs/goal-spec-...> <orchestrator agent id prefix> [--cap]
// (for when the grader changed after a costly run; reads report.json, replay.json, the team folder and the timelines the run saved).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTeam, loadTimeline } from '../audit/data';
import { gradeGoalSpec, passed, renderChecks } from '../scenarios/goal-spec/grade';

const [dir, prefix, ...flags] = process.argv.slice(2);
if (!dir || !prefix) { console.error('usage: goal-spec-regrade <run folder> <orchestrator agent id prefix> [--cap]'); process.exit(2); }
const file = readdirSync(join(dir, 'timelines')).find(name => name.startsWith(prefix));
if (!file) { console.error(`no timeline starting ${prefix} in ${dir}/timelines`); process.exit(2); }
const before = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as { replay?: { works: boolean; idempotent: boolean }; correction?: string; blockedBeforeLaunch?: number };
const team = loadTeam(join(dir, 'team'));
const replay = existsSync(join(dir, 'replay.json')) ? (JSON.parse(readFileSync(join(dir, 'replay.json'), 'utf8')) as { works: boolean; idempotent: boolean }) : before.replay;
const checks = gradeGoalSpec({
  timeline: loadTimeline(join(dir, 'timelines', file)), context: team.context, tasks: team.tasks,
  reports: team.reports.map(report => ({ label: report.label, taskNumber: report.taskNumber, text: report.text })),
  ...(replay ? { replay } : {}), ...(before.correction ? { correction: before.correction } : {}), ...(flags.includes('--cap') ? { cap: true } : {}), blockedBeforeLaunch: before.blockedBeforeLaunch ?? 0,
});
const ok = passed(checks);
writeFileSync(join(dir, 'report.regraded.json'), `${JSON.stringify({ passed: ok, replay, checks }, null, 2)}\n`);
console.log(`${renderChecks(checks)}\n== ${ok ? 'PASSED' : 'FAILED'} (regraded ${dir})`);
