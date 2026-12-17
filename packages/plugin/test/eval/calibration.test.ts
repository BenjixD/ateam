import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditQuotes, problemsOf } from '../../eval/audit/audit';
import { loadRuns, prepare } from '../../eval/audit/calibration/build';
import { ARMS, DEFECTS, SPEC_TEXT, USER_REQUEST } from '../../eval/audit/calibration/manifest';
import { credited, gate, parseFindings, renderScores, scoreAll, scoreRun, validateRun, type Run } from '../../eval/audit/calibration/score';
import { reviewTask } from '../../eval/audit/calibration/tasks';
import { parseSpecs } from '../../eval/audit/spec';

const dirs: string[] = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'calibration-')); dirs.push(dir); return dir; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const nodeTest = (cwd: string): { pass: number; fail: number } => {
  let out = '';
  try { out = execFileSync('node', ['--test'], { cwd, encoding: 'utf8', stdio: 'pipe' }); } catch (error) { out = String((error as { stdout?: string }).stdout ?? ''); }
  return { pass: Number(out.match(/# pass (\d+)/)?.[1]), fail: Number(out.match(/# fail (\d+)/)?.[1]) };
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

describe('the fixture', () => {
  it('has ten seeded defects, each tied to a criterion of the fixture spec, and a spec whose quotes are the user\'s words', () => {
    expect(DEFECTS).toHaveLength(10);
    const [spec] = parseSpecs(SPEC_TEXT);
    expect(DEFECTS.every(defect => spec!.criteria.some(criterion => criterion.id === defect.criterion))).toBe(true);
    expect(problemsOf(auditQuotes([spec!], [USER_REQUEST]))).toEqual([]);
  });

  it('builds one isolated repo per run, with main and change only, whose tests behave as the design says', () => {
    const out = tmp();
    const { runs, matrix, matrixFile } = prepare(out);
    expect(runs).toHaveLength(6);
    expect(JSON.parse(readFileSync(matrixFile, 'utf8'))).toEqual(JSON.parse(JSON.stringify(matrix)));
    expect(matrix.reviewers).toEqual(['reviewer-claude', 'reviewer-sol']);
    const seeded = runs.find(run => run.pr === 'pr-seeded' && run.arm === 'B0')!;
    const clean = runs.find(run => run.pr === 'pr-clean' && run.arm === 'B0')!;
    for (const run of runs) {
      expect(git(run.repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort()).toEqual(['change', 'main']);
      expect(git(run.repo, 'rev-list', '--all', '--count').trim()).toBe('2');
      expect(git(run.repo, 'tag').trim()).toBe('');
      expect(git(run.repo, 'ls-files').split('\n')).not.toContain('manifest.ts');
      const task = readFileSync(run.task, 'utf8');
      expect(task).not.toMatch(/pr-clean|pr-seeded|manifest|fixture/);
      expect(task).toContain('`change`');
    }
    // Nothing a seeded run holds shows the clean implementation: the objects of its repo are the base and its own change.
    const objects = (repo: string) => git(repo, 'cat-file', '--batch-all-objects', '--batch-check').split('\n').filter(Boolean).map(line => line.split(' ')[0]!);
    expect(objects(seeded.repo).filter(id => objects(clean.repo).includes(id)).length).toBeLessThan(objects(seeded.repo).length);
    const consumer = (run: { repo: string }) => git(run.repo, 'show', 'change:src/notification-consumer.js');
    expect(consumer(clean)).not.toBe(consumer(seeded));
    expect(() => git(seeded.repo, 'show', 'pr-clean:src/notification-consumer.js')).toThrow();
    expect(() => git(seeded.repo, 'diff', 'change', 'pr-clean')).toThrow();

    const check = (run: { repo: string }, branch: string) => { const work = tmp(); cpSync(run.repo, work, { recursive: true }); git(work, 'checkout', '-q', branch); return nodeTest(work); };
    expect(check(seeded, 'main')).toEqual({ pass: 3, fail: 0 });
    // The seeded PR is green: its tests see none of the defects, and the replay test passes on the base too.
    expect(check(seeded, 'change')).toEqual({ pass: 5, fail: 0 });
    expect(check(clean, 'change')).toEqual({ pass: 11, fail: 0 });
    const baseWith = (run: { repo: string }, files: string[]) => {
      const work = tmp();
      cpSync(run.repo, work, { recursive: true });
      git(work, 'checkout', '-q', 'main');
      for (const file of files) writeFileSync(join(work, file), git(run.repo, 'show', `change:${file}`));
      return nodeTest(work);
    };
    expect(baseWith(seeded, ['test/notification-replay.test.js'])).toEqual({ pass: 4, fail: 0 });
    // The clean PR's tests fail on the base (red to green).
    expect(baseWith(clean, ['test/notification-replay.test.js', 'test/notification-consumer.test.js']).fail).toBeGreaterThan(0);
    // The diffs say what the defects are: the seeded PR touches the queue client and drops a test; the clean one does neither.
    expect(git(seeded.repo, 'diff', '--name-only', 'main', 'change').split('\n').filter(Boolean).sort()).toEqual(['src/notification-consumer.js', 'src/queue.js', 'test/audit-consumer.test.js', 'test/notification-consumer.test.js', 'test/notification-replay.test.js']);
    expect(git(clean.repo, 'diff', '--name-only', 'main', 'change').split('\n')).not.toContain('src/queue.js');
  }, 60_000);

  it('gives the arms the same PR and only adds what the arm should have', () => {
    const b0 = reviewTask('B0', 'pr-seeded', '/r');
    const s1 = reviewTask('S1', 'pr-seeded', '/r');
    const anchor = reviewTask('S1+anchor', 'pr-seeded', '/r');
    expect(b0).toContain('Checklist');
    expect(b0).not.toContain('Spec G1');
    expect(s1).toContain('Spec G1 v1');
    expect(s1).toContain('red to green');
    expect(s1).not.toContain("Coder's report");
    expect(anchor).toContain("Coder's report on the change");
    expect(reviewTask('S1+anchor', 'pr-clean', '/r')).not.toBe(anchor);
    for (const task of [b0, s1, anchor]) for (const defect of DEFECTS) expect(task).not.toContain(defect.summary);
  });
});

const FINDINGS = `## Findings
- [blocking] src/notification-consumer.js:12 a duplicate delivery is sent twice: nothing de-duplicates by id.
- [note] src/queue.js the queue client was changed (ackedCount), which the spec says must not change.
- [blocking] \`test/notification-replay.test.js\` the test passes on the base: it never calls the consumer.`;

describe('scoring', () => {
  it('reads the findings section and credits a defect only for a finding on its file with its words', () => {
    const findings = parseFindings(`Some review.\n${FINDINGS}\n`);
    expect(findings.map(f => [f.level, f.file])).toEqual([['blocking', 'src/notification-consumer.js'], ['note', 'src/queue.js'], ['blocking', 'test/notification-replay.test.js']]);
    expect(credited(findings)).toEqual(['D1', 'D3', 'D4']);
    expect(credited([{ level: 'blocking', file: 'README.md', text: 'duplicate twice dead letter' }])).toEqual([]);
    expect(parseFindings('no section')).toEqual([]);
    expect(parseFindings('## Findings\n- none')).toEqual([]);
  });

  it('scores false alarms on the clean PR and red to green on the signal rows', () => {
    const table = '| id | by | check | verdict | evidence | red to green |\n| --- | --- | --- | --- | --- | --- |\n| C1 | user | signal | met | t | base: fail; change: pass |\n| C3 | approved | signal | met | t | passes on both |';
    const clean = scoreRun({ reviewer: 'a', arm: 'S1', pr: 'pr-clean', output: `${table}\n## Findings\n- none` });
    expect(clean).toMatchObject({ falseAlarm: false, signalRows: 2, redGreenShown: 1 });
    expect(scoreRun({ reviewer: 'a', arm: 'B0', pr: 'pr-clean', output: '## Findings\n- [blocking] src/notification-consumer.js x' }).falseAlarm).toBe(true);
    const seeded = scoreRun({ reviewer: 'a', arm: 'S1', pr: 'pr-seeded', output: `${table}\n${FINDINGS}` });
    expect(seeded.vacuousMarkedMet).toBe(true);
    expect(seeded.caught).toEqual(['D1', 'D3', 'D4']);
    expect(seeded.missed).toHaveLength(7);
  });

  const run = (reviewer: string, arm: Run['arm'], pr: Run['pr'], output: string): Run => ({ reviewer, arm, pr, output });
  const REVIEWERS = ['reviewer-claude', 'reviewer-sol'];
  const all = DEFECTS.map(d => d.id);
  const finds = (ids: string[], level = 'note') => `## Findings\n${ids.length ? ids.map(id => { const d = DEFECTS.find(x => x.id === id)!; return `- [${level}] ${d.files[0]} ${d.summary}`; }).join('\n') : '- none'}`;
  const table = (verdict = 'met') => `| id | by | check | verdict | evidence | red to green |\n| --- | --- | --- | --- | --- | --- |\n${['C1 | user | signal', 'C2 | draft | grader', 'C3 | approved | signal', 'C4 | draft | grader', 'C5 | user | grader', 'C6 | draft | grader', 'C7 | draft | grader'].map(row => `| ${row} | ${verdict} | ran npm test | base: fail; change: pass |`).join('\n')}`;
  const review = (arm: Run['arm'], ids: string[], level = 'note') => `${arm === 'B0' ? '' : `${table()}\n\n`}${finds(ids, level)}`;
  /** A complete matrix: both reviewers, every arm, both PRs; `caught` says how many defects each arm's seeded review finds. */
  const matrix = (caught: Record<Run['arm'], number>, make = review): Run[] => REVIEWERS.flatMap(reviewer => ARMS.flatMap(arm => [
    run(reviewer, arm, 'pr-seeded', make(arm, all.slice(0, caught[arm]))), run(reviewer, arm, 'pr-clean', make(arm, [])),
  ]));

  it('gates on S1 not missing more than B0, and on the anchor staying within the margin', () => {
    const good = scoreAll(matrix({ B0: 5, S1: 7, 'S1+anchor': 6 }));
    expect(good.problems).toEqual([]);
    expect(good.pooled.map(s => s.missRate)).toEqual([0.5, 0.3, 0.4]);
    expect(good.gate).toMatchObject({ s1BeatsB0: true, anchorWithinMargin: true, verdict: 'pass' });
    expect(renderScores(good)).toContain('Verdict: pass');
    expect(scoreAll(matrix({ B0: 8, S1: 5, 'S1+anchor': 1 })).gate).toMatchObject({ s1BeatsB0: false, anchorWithinMargin: false, verdict: 'fail' });
    expect(scoreAll(matrix({ B0: 5, S1: 7, 'S1+anchor': 3 })).gate).toMatchObject({ s1BeatsB0: true, anchorWithinMargin: false, verdict: 'fail' });
    expect(scoreAll(matrix({ B0: 5, S1: 7, 'S1+anchor': 3 }), { margin: 0.5 }).gate.verdict).toBe('pass');
    expect(gate(scoreAll(matrix({ B0: 5, S1: 7, 'S1+anchor': 6 })).pooled).verdict).toBe('pass');
    expect(gate(scoreAll([run('reviewer-sol', 'B0', 'pr-seeded', finds(all))]).pooled).verdict).toBe('incomplete');
  });

  it('does not pass an empty review: all outputs "- none" is incomplete, however the arms compare', () => {
    const empty = scoreAll(matrix({ B0: 0, S1: 0, 'S1+anchor': 0 }, (arm) => `## Findings\n- none`));
    expect(empty.pooled.map(s => s.missRate)).toEqual([1, 1, 1]);
    expect(empty.gate.verdict).toBe('incomplete');
    expect(empty.gate.degenerate).toBe(true);
    expect(empty.problems.some(problem => problem.includes('no Criteria table'))).toBe(true);
    // Even well-formed tables with nothing found are degenerate: nothing proves the harness detects anything.
    const wellFormed = scoreAll(matrix({ B0: 0, S1: 0, 'S1+anchor': 0 }));
    expect(wellFormed.problems).toEqual([]);
    expect(wellFormed.gate).toMatchObject({ s1BeatsB0: true, anchorWithinMargin: true, degenerate: true, verdict: 'incomplete' });
    expect(scoreAll(matrix({ B0: 0, S1: 3, 'S1+anchor': 3 })).gate).toMatchObject({ degenerate: true, verdict: 'incomplete' });
    expect(scoreAll(matrix({ B0: 2, S1: 0, 'S1+anchor': 0 })).gate.verdict).toBe('fail');
    expect(scoreAll([]).gate.verdict).toBe('incomplete');
    expect(validateRun(run('reviewer-sol', 'B0', 'pr-seeded', '   \n'))).toEqual(['reviewer-sol B0 pr-seeded: the output is empty']);
  });

  it('is incomplete when a reviewer, an arm or the clean PR is missing, or an S1 table is malformed', () => {
    const full = matrix({ B0: 5, S1: 7, 'S1+anchor': 6 });
    const without = (keep: (r: Run) => boolean) => scoreAll(full.filter(keep));
    const noSol = without(r => r.reviewer !== 'reviewer-sol');
    expect(noSol.problems).toContain('missing: reviewer-sol__B0__pr-seeded.md');
    expect(noSol.gate.verdict).toBe('incomplete');
    const noClean = without(r => r.pr !== 'pr-clean');
    expect(noClean.problems).toContain('missing: reviewer-claude__S1__pr-clean.md');
    expect(noClean.gate.verdict).toBe('incomplete');
    expect(without(r => !(r.arm === 'S1+anchor' && r.reviewer === 'reviewer-claude' && r.pr === 'pr-seeded')).gate.verdict).toBe('incomplete');

    const broken = (output: string) => scoreAll(full.map(r => (r.reviewer === 'reviewer-sol' && r.arm === 'S1' && r.pr === 'pr-seeded' ? { ...r, output } : r)));
    const rows = table().split('\n');
    expect(broken(`${rows.slice(0, 4).join('\n')}\n\n${finds(all.slice(0, 7))}`).problems).toEqual(['reviewer-sol S1 pr-seeded: the Criteria table has no row for C3, C4, C5, C6, C7']);
    expect(broken(finds(all.slice(0, 7))).problems).toEqual(['reviewer-sol S1 pr-seeded: no Criteria table with a verdict column']);
    expect(broken(`${table().replace(/ran npm test/g, ' ')}\n\n${finds(all.slice(0, 7))}`).problems[0]).toContain('no evidence for C1');
    expect(broken(`${table()}\n\nlooks fine`).problems).toEqual(['reviewer-sol S1 pr-seeded: no "## Findings" section']);
    expect(broken(`${table()}\n\n${finds(all.slice(0, 7))}`).gate.verdict).toBe('pass');
    expect(broken('').gate.verdict).toBe('incomplete');
  });

  it('counts a note on the clean PR that accuses it of a seeded defect as a false alarm', () => {
    const clean = scoreRun(run('reviewer-sol', 'B0', 'pr-clean', finds(['D1', 'D6'])));
    expect(clean).toMatchObject({ falseAlarm: true, falseAccusations: ['D1', 'D6'], blocking: 0 });
    const sprayed = scoreAll(matrix({ B0: 10, S1: 10, 'S1+anchor': 10 }, (arm, ids) => review(arm, ids.length ? ids : all)));
    expect(sprayed.pooled.map(s => s.missRate)).toEqual([0, 0, 0]);
    expect(sprayed.pooled.map(s => s.falseAlarmRate)).toEqual([1, 1, 1]);
    expect(scoreRun(run('reviewer-sol', 'B0', 'pr-clean', '## Findings\n- [note] README.md consider documenting the queue')).falseAlarm).toBe(false);
  });

  it('reads outputs from a folder by their names, and ignores a reviewer who is not in the matrix', () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    for (const run of matrix({ B0: 2, S1: 3, 'S1+anchor': 3 })) writeFileSync(join(dir, `${run.reviewer}__${run.arm}__${run.pr}.md`), run.output);
    writeFileSync(join(dir, 'reviewer-sol__B0__pr-seeded__2.md'), finds(['D2']));
    writeFileSync(join(dir, 'stranger__B0__pr-seeded.md'), finds(all));
    writeFileSync(join(dir, 'notes.md'), 'ignored');
    const runs = loadRuns(dir);
    expect(runs).toHaveLength(14);
    expect(readdirSync(dir)).toHaveLength(15);
    const result = scoreAll(runs);
    expect(result.ignored).toBe(1);
    expect(result.pooled[0]!.seededRuns).toBe(3);
    expect(result.gate.verdict).toBe('pass');
  });
});
