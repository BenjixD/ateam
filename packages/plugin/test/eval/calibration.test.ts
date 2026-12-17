import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditQuotes, problemsOf } from '../../eval/audit/audit';
import { loadRuns, prepare } from '../../eval/audit/calibration/build';
import { ARMS, DEFECTS, SPEC_TEXT, USER_REQUEST } from '../../eval/audit/calibration/manifest';
import { credited, gate, parseFindings, renderScores, scoreAll, scoreRun, type Run } from '../../eval/audit/calibration/score';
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

  it('builds a repo with the base, a seeded PR and a clean PR whose tests behave as the design says', () => {
    const out = tmp();
    const { repo, tasks } = prepare(out);
    expect(tasks).toHaveLength(6);
    expect(git(repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort()).toEqual(['main', 'pr-clean', 'pr-seeded']);
    expect(git(repo, 'ls-files').split('\n')).not.toContain('manifest.ts');

    const check = (branch: string) => { const work = tmp(); cpSync(repo, work, { recursive: true }); git(work, 'checkout', '-q', branch); return nodeTest(work); };
    expect(check('main')).toEqual({ pass: 3, fail: 0 });
    // The seeded PR is green: its tests see none of the defects, and the replay test passes on the base too.
    expect(check('pr-seeded')).toEqual({ pass: 5, fail: 0 });
    expect(check('pr-clean')).toEqual({ pass: 11, fail: 0 });
    const baseWithReplay = tmp();
    cpSync(repo, baseWithReplay, { recursive: true });
    git(baseWithReplay, 'checkout', '-q', 'main');
    writeFileSync(join(baseWithReplay, 'test', 'notification-replay.test.js'), git(repo, 'show', 'pr-seeded:test/notification-replay.test.js'));
    expect(nodeTest(baseWithReplay)).toEqual({ pass: 4, fail: 0 });
    // The clean PR's tests fail on the base (red to green).
    const baseWithClean = tmp();
    cpSync(repo, baseWithClean, { recursive: true });
    git(baseWithClean, 'checkout', '-q', 'main');
    for (const file of ['test/notification-replay.test.js', 'test/notification-consumer.test.js']) writeFileSync(join(baseWithClean, file), git(repo, 'show', `pr-clean:${file}`));
    expect(nodeTest(baseWithClean).fail).toBeGreaterThan(0);
    // The diffs say what the defects are: the seeded PR touches the queue client and drops a test; the clean one does neither.
    expect(git(repo, 'diff', '--name-only', 'main', 'pr-seeded').split('\n').filter(Boolean).sort()).toEqual(['src/notification-consumer.js', 'src/queue.js', 'test/audit-consumer.test.js', 'test/notification-consumer.test.js', 'test/notification-replay.test.js']);
    expect(git(repo, 'diff', '--name-only', 'main', 'pr-clean').split('\n')).not.toContain('src/queue.js');
  });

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
  const find = (ids: string[]) => `## Findings\n${ids.map(id => { const d = DEFECTS.find(x => x.id === id)!; return `- [note] ${d.files[0]} ${d.summary}`; }).join('\n')}`;

  it('gates on S1 not missing more than B0, and on the anchor staying within the margin', () => {
    const all = DEFECTS.map(d => d.id);
    const good = scoreAll([
      run('a', 'B0', 'pr-seeded', find(all.slice(0, 5))), run('a', 'S1', 'pr-seeded', find(all.slice(0, 7))), run('a', 'S1+anchor', 'pr-seeded', find(all.slice(0, 6))),
      run('b', 'B0', 'pr-seeded', find(all.slice(0, 4))), run('b', 'S1', 'pr-seeded', find(all.slice(0, 6))), run('b', 'S1+anchor', 'pr-seeded', find(all.slice(0, 5))),
    ]);
    expect(good.pooled.map(s => s.missRate)).toEqual([0.55, 0.35, 0.45]);
    expect(good.gate).toMatchObject({ s1BeatsB0: true, anchorWithinMargin: true, verdict: 'pass' });
    expect(good.disagreement.S1).toBeCloseTo(0.1);
    const worse = scoreAll([run('a', 'B0', 'pr-seeded', find(all.slice(0, 8))), run('a', 'S1', 'pr-seeded', find(all.slice(0, 5))), run('a', 'S1+anchor', 'pr-seeded', find(all.slice(0, 1)))]);
    expect(worse.gate).toMatchObject({ s1BeatsB0: false, anchorWithinMargin: false, verdict: 'fail' });
    expect(gate(scoreAll([run('a', 'B0', 'pr-seeded', find(all))]).pooled).verdict).toBe('incomplete');
    expect(renderScores(good)).toContain('Verdict: pass');
  });

  it('reads outputs from a folder by their names', () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    for (const arm of ARMS) writeFileSync(join(dir, `reviewer-sol__${arm}__pr-seeded.md`), find(['D1']));
    writeFileSync(join(dir, 'reviewer-sol__B0__pr-seeded__2.md'), find(['D2']));
    writeFileSync(join(dir, 'notes.md'), 'ignored');
    const runs = loadRuns(dir);
    expect(runs).toHaveLength(4);
    expect(readdirSync(dir)).toHaveLength(5);
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('ignored');
    expect(scoreAll(runs).pooled[0]!.seededRuns).toBe(2);
  });
});
