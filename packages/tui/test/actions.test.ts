import { describe, expect, it } from 'vitest';
import { DEFAULT_ITERM_CLI, focusPane, openPr, type Exec } from '../src/actions';

const recorder = (fail?: (file: string, args: string[]) => Error | undefined) => {
  const calls: [string, string[]][] = [];
  const run: Exec = async (file, args) => {
    calls.push([file, args]);
    const error = fail?.(file, args);
    if (error) throw error;
    return '';
  };
  return { run, calls };
};

describe('open PR', () => {
  it('opens a GitHub PR url in the browser', async () => {
    const { run, calls } = recorder();
    await openPr('https://github.com/o/r/pull/46', run);
    expect(calls).toEqual([['open', ['https://github.com/o/r/pull/46']]]);
  });
  it('refuses anything that is not a GitHub PR url', async () => {
    const { run, calls } = recorder();
    await expect(openPr('file:///etc/passwd', run)).rejects.toThrow('not a GitHub PR url');
    await expect(openPr('https://github.com/o/r/pull/46; rm -rf /', run)).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('focus pane', () => {
  it('runs the configured iterm-mcp CLI: pane focus <id> --json', async () => {
    const { run, calls } = recorder();
    await focusPane('AB-12', '/cli/index.js', run);
    expect(calls).toEqual([['node', ['/cli/index.js', 'pane', 'focus', 'AB-12', '--json']]]);
  });
  it('defaults to the iterm-mcp build on this machine', async () => {
    const { run, calls } = recorder();
    await focusPane('AB-12', undefined, run);
    expect(calls[0]).toEqual(['node', [DEFAULT_ITERM_CLI, 'pane', 'focus', 'AB-12', '--json']]);
  });
  it('falls back to iterm-mcp on PATH when the configured CLI is not there', async () => {
    const { run, calls } = recorder(file => (file === 'node' ? new Error("Cannot find module '/cli/index.js'") : undefined));
    await focusPane('AB-12', '/cli/index.js', run);
    expect(calls.map(([file]) => file)).toEqual(['node', 'iterm-mcp']);
    expect(calls[1][1]).toEqual(['pane', 'focus', 'AB-12', '--json']);
  });
  it('falls back to osascript when neither CLI knows pane focus', async () => {
    const { run, calls } = recorder(file => (file === 'osascript' ? undefined : new Error('Usage: iterm-mcp pane ...')));
    await focusPane('AB-12', '/cli/index.js', run);
    expect(calls.map(([file]) => file)).toEqual(['node', 'iterm-mcp', 'osascript']);
    expect(calls[2][1][1]).toContain('"AB-12"');
  });
  it('reports a pane that is not open instead of trying again', async () => {
    const { run, calls } = recorder(() => new Error('iterm-mcp: iTerm session not found: AB-12'));
    await expect(focusPane('AB-12', '/cli/index.js', run)).rejects.toThrow('not found');
    expect(calls).toHaveLength(1);
  });
  it('accepts a real-format id (w0t0p0:UUID) and asks the CLI for the bare uuid', async () => {
    const { run, calls } = recorder();
    await focusPane('w0t0p0:00000001-0002-0003-0004-000000000005', '/cli/index.js', run);
    expect(calls).toEqual([['node', ['/cli/index.js', 'pane', 'focus', '00000001-0002-0003-0004-000000000005', '--json']]]);
  });
  it('keeps an id with a colon intact in the osascript fallback', async () => {
    const { run, calls } = recorder(file => (file === 'osascript' ? undefined : new Error('Usage')));
    await focusPane('AB:12', '/cli/index.js', run);
    expect(calls[2][1][1]).toContain('"AB:12"');
  });
  it('refuses an id that is not an iTerm session id', async () => {
    const { run, calls } = recorder();
    await expect(focusPane('x" & do shell script "y', '/cli/index.js', run)).rejects.toThrow('not an iTerm session id');
    expect(calls).toEqual([]);
  });
});
