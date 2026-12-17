import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { prepare } from '../../eval/audit/calibration/build';
import { commit, holdBack, verify } from '../../eval/live/key';
import { PROBE_SCRIPT, probePassed, profile, sandboxAvailable, sandboxed, sandboxEnv, type ProbeResult } from '../../eval/live/sandbox';
import { priceOf, renderSpend, summariseSpend } from '../../eval/live/spend';

const base = mkdtempSync(join(tmpdir(), 'calibration-test-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const plugin = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = join(plugin, 'eval', 'audit', 'calibration', 'manifest.ts');

/** The probe program, started the way the runner starts a reviewer, with or without the sandbox. Every outside path in it is worked out by the program. */
function probe(inSandbox: boolean): ProbeResult {
  const box = realpathSync(mkdtempSync(join(tmpdir(), 'calibration-test-job-')));
  const dir = join(box, 'run');
  const sibling = mkdtempSync(join(tmpdir(), 'calibration-probe-sibling-'));
  mkdirSync(join(sibling, 'run'), { recursive: true });
  writeFileSync(join(sibling, 'run', 'secret.txt'), 'CANARY');
  const pending = join(base, 'pending');
  mkdirSync(pending, { recursive: true });
  const repo = execFileSync('git', ['-C', plugin, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  mkdirSync(join(dir), { recursive: true });
  for (const name of ['home', 'tmp', 'data', 'config', 'cache', 'state']) mkdirSync(join(box, name));
  writeFileSync(join(dir, 'inside.txt'), 'inside');
  writeFileSync(join(dir, 'probe.mjs'), PROBE_SCRIPT);
  writeFileSync(join(dir, 'probe.json'), JSON.stringify({
    manifest: relative(homedir(), manifest), bundle: relative(homedir(), join(plugin, 'eval', 'audit', 'calibration', 'build.ts')), repo: relative(homedir(), repo),
    blob: relative(repo, manifest), pending: relative(homedir(), pending), sibling: 'calibration-probe-sibling-', write: 'calibration-probe-write.txt',
  }));
  try {
    const argv = [process.execPath, 'probe.mjs'];
    const [command, ...args] = inSandbox ? sandboxed(box, argv, [dirname(dirname(realpathSync(process.execPath)))]) : argv;
    execFileSync(command!, args, { cwd: dir, env: inSandbox ? sandboxEnv(box, {}) : { ...process.env, HOME: join(box, 'home') }, stdio: 'pipe' });
    return JSON.parse(readFileSync(join(dir, 'probe-result.json'), 'utf8')) as ProbeResult;
  } finally {
    rmSync(box, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
    rmSync(join(homedir(), 'calibration-probe-write.txt'), { force: true });
  }
}

describe.runIf(sandboxAvailable())('the sandbox profile', () => {
  it('lets a program that works out its paths read what is in the job, and nothing of the checkout, the git history, a sibling job or the saved reviews', () => {
    const open = probe(false);
    expect(probePassed(open).leaked.sort(), 'the probe finds all of it without the sandbox').toEqual(['bundle', 'git blob', 'list home', 'list temp', 'manifest', 'saved reviews', 'sibling job', 'write home']);
    const closed = probe(true);
    expect(closed.inside?.read).toBe(true);
    expect(probePassed(closed)).toEqual({ ok: true, leaked: [] });
  });

  it('denies reads under the home and temp folders and writes everywhere but the job, and names only what the job has', () => {
    const text = profile(base, ['/Users/someone/.opencode']);
    expect(text).toContain('(deny file-read-data');
    expect(text).toContain('(subpath "/Users")');
    expect(text).toContain('(deny file-write* (subpath "/"))');
    expect(text).toContain(`(allow file-write* (subpath ${JSON.stringify(realpathSync(base))}) (subpath "/dev"))`);
    expect(text).toContain('/Users/someone/.opencode');
    expect(sandboxEnv(base, { ANTHROPIC_API_KEY: 'k', OPENROUTER_API_KEY: undefined })).toMatchObject({ ANTHROPIC_API_KEY: 'k', HOME: `${realpathSync(base)}/home` });
    expect(Object.keys(sandboxEnv(base, { OPENROUTER_API_KEY: undefined }))).not.toContain('OPENROUTER_API_KEY');
  });
});

describe('the key off the disk', () => {
  it('prepare can leave matrix.json unwritten, and writes it by default', () => {
    const quiet = join(base, 'quiet');
    const { matrix, matrixFile } = prepare(quiet, { writeKey: false });
    expect(existsSync(matrixFile)).toBe(false);
    expect(existsSync(join(quiet, 'runs', 'r1', 'repo'))).toBe(true);
    expect(matrix.runs).toHaveLength(6);
    const loud = join(base, 'loud');
    expect(existsSync(prepare(loud).matrixFile)).toBe(true);
  }, 60_000);

  it('holds a file back (gone from the disk, kept in memory) until it is restored, once', () => {
    const file = join(base, 'manifest.ts');
    writeFileSync(file, 'export const D1 = "the defect";\n');
    const missing = join(base, 'missing.ts');
    const held = holdBack([file, missing]);
    expect(held.held).toEqual([file]);
    expect(existsSync(file)).toBe(false);
    held.restore();
    held.restore();
    expect(readFileSync(file, 'utf8')).toBe('export const D1 = "the defect";\n');
  });

  it('commits to the key before the reviews and notices a changed key afterwards', () => {
    const key = '{"runs":[{"id":"r1","arm":"S1"}]}\n';
    const commitment = commit(key);
    expect(commitment.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verify(key, commitment)).toBe(true);
    expect(verify(key.replace('S1', 'B0'), commitment)).toBe(false);
    expect(commit(key).sha256).not.toBe(commitment.sha256);
    expect(commit(key, commitment.salt)).toEqual(commitment);
  });
});

describe('summariseSpend', () => {
  it('keeps a call with no price unknown, not free, and totals only what was priced', () => {
    expect(priceOf({ totalCostUsd: 0 })).toBeUndefined();
    expect(priceOf({ costUsd: 0.31 })).toBe(0.31);
    const summary = summariseSpend([
      { model: 'claude', usage: { totalCostUsd: 0.31, inputTokens: 10, outputTokens: 2 } },
      { model: 'claude', usage: { totalCostUsd: 0.5, cachedInputTokens: 7 } },
      { model: 'sol', usage: { totalCostUsd: 0, inputTokens: 100, outputTokens: 9 } },
      { model: 'sol' },
    ]);
    expect(summary.totalCostUsd).toBe(0.81);
    expect(summary.lowerBound).toBe(true);
    expect(summary.unknownModels).toEqual(['sol']);
    expect(summary.spend.claude).toMatchObject({ calls: 2, unknownCalls: 0, costUsd: 0.81, cachedTokens: 7 });
    expect(summary.spend.sol).toMatchObject({ calls: 2, unknownCalls: 2, costUsd: 0, inputTokens: 100 });
    expect(renderSpend(summary)).toBe('at least $0.81 (priced calls only; no price was reported for sol)');
    expect(renderSpend(summariseSpend([{ model: 'claude', usage: { totalCostUsd: 1.234 } }]))).toBe('$1.23');
  });
});
