// Copies the built plugin to where OpenCode loads local plugins from: ~/.config/opencode/plugins/agent-teams/tui.js.
import { copyFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const target = join(process.env.OPENCODE_CONFIG_DIR ?? join(homedir(), '.config', 'opencode'), 'plugins', 'agent-teams');
await mkdir(target, { recursive: true });
await copyFile('dist/tui.js', join(target, 'tui.js'));
console.log(`installed ${join(target, 'tui.js')}`);
