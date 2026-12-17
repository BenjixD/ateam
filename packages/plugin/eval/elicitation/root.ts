import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The plugin's folder, found from this file or from the bundle in eval-dist/ (the scripts bundle first, then run). */
export const pluginRoot = ((): string => {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, 'package.json'))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error('package.json not found above the eval');
    dir = parent;
  }
  return dir;
})();
export const elicitationDir = join(pluginRoot, 'eval', 'elicitation');
