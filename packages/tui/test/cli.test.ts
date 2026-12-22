import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliName, defaultCli } from '../src/cli';

const SHIM = '#!/bin/sh\nexec node "/Users/me/agent-teams/packages/plugin/dist/agent-teams.mjs" "$@"\n';
let root: string;
const dir = (name: string): string => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };
const put = (folder: string, name: string, text: string) => fs.writeFileSync(path.join(folder, name), text, { mode: 0o755 });

beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'at-tui-'))); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the plugin\'s command when none is named (G22 C1)', () => {
  it('is ateam when the ateam on PATH is this CLI\'s shim', () => {
    const bin = dir('bin');
    put(bin, 'ateam', SHIM);
    put(bin, 'agent-teams', SHIM);
    expect(defaultCli(bin)).toBe(path.join(bin, 'ateam'));
  });

  it('is agent-teams when ateam is not installed, or PATH is empty', () => {
    const bin = dir('bin');
    put(bin, 'agent-teams', SHIM);
    expect(defaultCli(bin)).toBe('agent-teams');
    expect(defaultCli('')).toBe('agent-teams');
    expect(defaultCli(undefined)).toMatch(/(^|\/)(ateam|agent-teams)$/);
  });

  it('is agent-teams when the ateam on PATH is another tool\'s: a script, a node wrapper that is not the shim, a link to either', () => {
    for (const text of ['#!/bin/sh\necho other\n', '#!/bin/sh\nexec node "/x/agent-teams/other.js" "$@"\n', '#!/bin/sh\nexec node "/x/agent-teams.mjs" "$@"\necho more\n']) {
      const bin = dir(`foreign-${Math.random()}`);
      put(bin, 'ateam', text);
      put(bin, 'agent-teams', SHIM);
      expect(defaultCli(bin)).toBe('agent-teams');
    }
    const bin = dir('linked');
    put(bin, 'real', '#!/bin/sh\necho other\n');
    fs.symlinkSync(path.join(bin, 'real'), path.join(bin, 'ateam'));
    expect(defaultCli(bin)).toBe('agent-teams');
  });

  it('only the first ateam on PATH counts', () => {
    const first = dir('first'); const second = dir('second');
    put(first, 'ateam', '#!/bin/sh\necho other\n');
    put(second, 'ateam', SHIM);
    expect(defaultCli([first, second].join(path.delimiter))).toBe('agent-teams');
    expect(defaultCli([second, first].join(path.delimiter))).toBe(path.join(second, 'ateam'));
  });

  it('a folder named ateam is not the command', () => {
    const bin = dir('bin');
    fs.mkdirSync(path.join(bin, 'ateam'));
    expect(defaultCli(bin)).toBe('agent-teams');
  });

  it('a shim without the execute bit is skipped, as the system would: the next executable ateam decides, else agent-teams', () => {
    const first = dir('first'); const second = dir('second');
    fs.writeFileSync(path.join(first, 'ateam'), SHIM, { mode: 0o644 });
    put(second, 'ateam', '#!/bin/sh\necho other\n');
    expect(defaultCli([first, second].join(path.delimiter))).toBe('agent-teams');
    expect(defaultCli(first)).toBe('agent-teams');
    put(second, 'ateam', SHIM);
    expect(defaultCli([first, second].join(path.delimiter))).toBe(path.join(second, 'ateam'));
  });

  it('an empty PATH entry is the current folder, where the system looks too', () => {
    const cwd = process.cwd();
    const here = dir('here');
    put(here, 'ateam', '#!/bin/sh\necho other\n');
    const other = dir('other');
    put(other, 'ateam', SHIM);
    try {
      process.chdir(here);
      expect(defaultCli(['', other].join(path.delimiter))).toBe('agent-teams');
    } finally {
      process.chdir(cwd);
    }
  });

  it('cliName is the command as typed', () => {
    expect(cliName('/Users/me/.local/bin/ateam')).toBe('ateam');
    expect(cliName('agent-teams')).toBe('agent-teams');
  });
});
