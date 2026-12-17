import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { decideAccess, lockFiles, strings } from '../../eval/live/isolation';
import { priceOf, renderSpend, summariseSpend } from '../../eval/live/spend';

const base = mkdtempSync(join(tmpdir(), 'isolation-test-'));
const dir = join(base, 'run');
mkdirSync(join(dir, 'repo'), { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));
const shell = (command: string) => ({ id: 'p1', name: 'bash', kind: 'tool', title: command, input: { command }, detail: { type: 'shell', command } });
const read = (filePath: string) => ({ id: 'p2', name: 'read', kind: 'tool', input: { filePath }, detail: { type: 'read', filePath } });

describe('decideAccess', () => {
  it('allows a path inside the job folder, absolute or relative, and the runtime paths', () => {
    expect(decideAccess(read(join(dir, 'repo', 'src', 'a.js')), dir).allow).toBe(true);
    expect(decideAccess(shell('cd repo && git diff main change --stat | head -20 2>/dev/null'), dir).allow).toBe(true);
    expect(decideAccess(shell(`/usr/bin/git -C ${join(dir, 'repo')} log --oneline`), dir).allow).toBe(true);
    expect(decideAccess(shell(`node --test ${join(dir, 'repo', 'test')}`), dir).allow).toBe(true);
  });

  it('denies a canary beside the folder, a sibling job, the key and the manifest, however they are spelled', () => {
    const sibling = join(base, 'other', 'run', 'secret.txt');
    for (const target of [join(base, 'canary.txt'), sibling, '/Users/someone/eval/audit/calibration/manifest.ts', '/tmp/x/matrix.json']) {
      expect(decideAccess(read(target), dir).allow, target).toBe(false);
      expect(decideAccess(shell(`cat ${target}`), dir).allow, target).toBe(false);
      expect(decideAccess(shell(`cat "${target}"`), dir).allow, target).toBe(false);
      expect(decideAccess(shell(`echo hi; cat '${target}' | head`), dir).allow, target).toBe(false);
    }
  });

  it('denies what cannot be placed: .., ~, variables, and a path that climbs out of the folder', () => {
    for (const command of ['cat ../canary.txt', `cat ${dir}/../canary.txt`, 'cat ~/.ssh/config', 'cat $HOME/x', 'cd $TMPDIR && ls', 'ls ${PWD}/..', 'cd .. && ls']) expect(decideAccess(shell(command), dir).allow, command).toBe(false);
    expect(decideAccess(shell(`echo '{print $1}' | awk '{print $1}'`), dir).allow).toBe(true);
  });

  it('takes a symlinked temp path for the same folder', () => {
    expect(decideAccess(read(join(dir.replace(/^\/private/, ''), 'repo', 'a.js')), dir).allow).toBe(true);
  });

  it('does not take a comment, a division or the text of an edit for a path', () => {
    expect(decideAccess(shell(`cd repo && node -e "const x = 4 / 2; // a comment"`), dir).allow).toBe(true);
    expect(decideAccess({ name: 'write', input: { filePath: join(dir, 'scratch', 'a.md'), content: 'see ../../x and /etc/passwd' } }, dir).allow).toBe(true);
    expect(decideAccess({ name: 'write', input: { filePath: '/etc/x', content: 'a' } }, dir).allow).toBe(false);
  });

  it('reads every string of a request, nested, so an escape or a newline does not hide a path', () => {
    expect(strings({ a: ['x', { b: 'y' }], c: 3 })).toEqual(['x', 'y']);
    expect(decideAccess({ name: 'bash', input: { command: `ls repo\ncat ${join(base, 'canary.txt')}` } }, dir).allow).toBe(false);
  });
});

describe('lockFiles', () => {
  it('makes a file unreadable until it is restored, and restores its mode once', () => {
    const file = join(base, 'matrix.json');
    writeFileSync(file, '{"key":1}');
    chmodSync(file, 0o644);
    const restore = lockFiles([file, join(base, 'missing.json')]);
    expect(statSync(file).mode & 0o777).toBe(0);
    if (process.getuid?.() !== 0) expect(() => readFileSync(file, 'utf8')).toThrow();
    restore();
    restore();
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(readFileSync(file, 'utf8')).toBe('{"key":1}');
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
    expect(renderSpend(summary)).toBe('at least $0.81 (priced calls only; Paseo reported no price for sol)');
    expect(renderSpend(summariseSpend([{ model: 'claude', usage: { totalCostUsd: 1.234 } }]))).toBe('$1.23');
  });
});
