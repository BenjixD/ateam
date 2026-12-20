// Copies the built plugin to where OpenCode loads local plugins from: ~/.config/opencode/plugins/agent-teams/tui.js.
// `--if-installed` (what `npm run build` ends with) only refreshes a copy that is already there, so a rebuild never leaves the sidebar
// OpenCode loads on an older build than the code (it once kept the "has no pane" toast after the fix was merged and built).
// It never writes through a link: a `tui.js` that is a symlink is replaced by the new file (the link's target is left as it was), and a
// plugin folder, or its `plugins` parent, that is a symlink is not touched (with a warning; `install:plugin` fails there, the build carries on).
// The config folder itself may be a link (a dotfiles setup): it is the user's own, the two folders below it are the ones this script owns.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const plugins = join(process.env.OPENCODE_CONFIG_DIR ?? join(homedir(), '.config', 'opencode'), 'plugins');
const target = join(plugins, 'agent-teams');
const installed = join(target, 'tui.js');
const statOf = async path => lstat(path).catch(error => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
const ifInstalled = process.argv.includes('--if-installed');

for (const path of [plugins, target]) {
  if ((await statOf(path))?.isSymbolicLink()) {
    console.warn(`warning: ${path} is a symlink: nothing written there (a copy would land in its target). Install into a real folder or link tui.js yourself.`);
    process.exit(ifInstalled ? 0 : 1);
  }
}
const present = await statOf(installed);
if (ifInstalled && !present) {
  console.log(`not installed at ${installed}: left alone (npm run install:plugin installs it)`);
} else {
  await mkdir(target, { recursive: true });
  // The new file is written beside the old one and renamed over it: a rename replaces a link and never follows it.
  // It is created exclusively (never through a link already at that path); `--staging-suffix=` fixes the name for the test of that.
  const suffix = process.argv.find(arg => arg.startsWith('--staging-suffix='))?.slice('--staging-suffix='.length) ?? `${process.pid}-${randomBytes(4).toString('hex')}`;
  const staging = `${installed}.new-${suffix}`;
  let created = false;
  try {
    await copyFile('dist/tui.js', staging, constants.COPYFILE_EXCL);
    created = true;
    await rename(staging, installed);
  } catch (error) {
    if (created) await rm(staging, { force: true });
    throw error;
  }
  console.log(`installed ${installed}${present?.isSymbolicLink() ? ' (it was a symlink: the link is replaced, its target is untouched)' : ''}; running OpenCode sessions keep the old sidebar until they are started again`);
}
