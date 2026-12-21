// Runs the iterm-mcp CLI (`pane open`, `pane close`).
import { execCommand } from '@getpaseo/plugin/server';
import type { CliRunner } from './team/windows';

/** `cli` is a `.js` file (run with node) or an executable. */
export function itermRunner(cli: () => Promise<string>): CliRunner {
  return async (args, signal) => {
    const path = await cli();
    const script = /\.m?js$/.test(path);
    const { stdout } = await execCommand(script ? 'node' : path, script ? [path, ...args] : args, { timeout: 30_000, signal });
    return stdout;
  };
}
