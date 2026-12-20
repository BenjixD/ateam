// Copies the built plugin to where OpenCode loads local plugins from: ~/.config/opencode/plugins/agent-teams/tui.js.
// `--if-installed` (what `npm run build` ends with) only refreshes a copy that is already there, so a rebuild never leaves the sidebar
// OpenCode loads on an older build than the code (it once kept the "has no pane" toast after the fix was merged and built).
import { copyFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const target = join(process.env.OPENCODE_CONFIG_DIR ?? join(homedir(), '.config', 'opencode'), 'plugins', 'agent-teams');
const installed = join(target, 'tui.js');
if (process.argv.includes('--if-installed') && !existsSync(installed)) {
  console.log(`not installed at ${installed}: left alone (npm run install:plugin installs it)`);
} else {
  await mkdir(target, { recursive: true });
  await copyFile('dist/tui.js', installed);
  console.log(`installed ${installed}; running OpenCode sessions keep the old sidebar until they are started again`);
}
