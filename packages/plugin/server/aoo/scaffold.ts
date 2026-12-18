// `agent-teams aoo new <name>`: a folder for your own always-on definition, copied from the built-in `_template`, in `~/.agent-teams/aoo/<name>/`.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { builtinDefinitionsDir, userDefinitionsDir } from './definition';
import type { Result } from './install';

const PLACEHOLDER = 'my-watcher';

export function scaffoldAoo(name: string | undefined, env: NodeJS.ProcessEnv = process.env): Result {
  if (!name || !/^[a-z][a-z0-9-]{0,40}$/.test(name)) return { code: 2, err: 'aoo new <name>: the name is lowercase letters, digits and dashes, starting with a letter.\n' };
  const from = builtinDefinitionsDir(env);
  const template = from ? join(from, '_template') : undefined;
  if (!template || !existsSync(template)) return { code: 1, err: 'The template folder (aoo/_template in the plugin) was not found.\n' };
  const to = join(userDefinitionsDir(env), name);
  if (existsSync(to)) return { code: 1, err: `${to} already exists; nothing was changed.\n` };
  mkdirSync(to, { recursive: true });
  const written: string[] = [];
  for (const file of readdirSync(template)) {
    const target = join(to, file.replaceAll(PLACEHOLDER, name));
    writeFileSync(target, readFileSync(join(template, file), 'utf8').replaceAll(PLACEHOLDER, name), { flag: 'wx' });
    written.push(target);
  }
  return { code: 0, out: `${written.map(w => `wrote ${w}`).join('\n')}\nEdit ${join(to, 'aoo.json')} (see the README there), then \`agent-teams aoo install ${name} --dry-run\` shows what it would do.\n`, json: { name, written } };
}
