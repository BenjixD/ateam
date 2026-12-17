// What a calibration reviewer can reach, enforced by the operating system: the reviewer's opencode runs under macOS `sandbox-exec`, so it and
// everything it starts (a shell, node, git) share one profile. Reads are denied under the home folders, the temp folders and the volumes
// (that is where the checkout, the bundled runner, the fixture, the git history, the saved reviews and the other jobs live), except the job's
// own folder and the tool that has to run; writes are denied everywhere except the job's folder and /dev. The system paths stay readable, as
// tools need them. The network is not restricted: the model is reached over it.
import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname } from 'node:path';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export const sandboxAvailable = (): boolean => process.platform === 'darwin' && existsSync(SANDBOX_EXEC);

const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
const quote = (path: string): string => JSON.stringify(path);
const unique = (paths: string[]): string[] => [...new Set(paths)];

/** Where reads are denied: the user's home folders, the temp folders (the system's and the machine's), and the volumes. */
export function deniedRoots(): string[] {
  return unique(['/Users', '/private/var/folders', '/private/tmp', '/Volumes', real(homedir()), real(tmpdir())]);
}

/** The profile for a job whose folder is `box`; `tools` are folders that must stay readable although they lie under a denied root (the agent's own install). */
export function profile(box: string, tools: string[] = []): string {
  const folder = real(box);
  const allowed = unique([folder, ...tools.map(real)]);
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read-data ${deniedRoots().map(root => `(subpath ${quote(root)})`).join(' ')})`,
    '(deny file-write* (subpath "/"))',
    `(allow file-write* (subpath ${quote(folder)}) (subpath "/dev"))`,
    `(allow file-read-data ${allowed.map(path => `(subpath ${quote(path)})`).join(' ')})`,
  ].join('\n');
}

/** The folder of an installed tool that the profile must leave readable: `~/.opencode` for `~/.opencode/bin/opencode`. */
export const installOf = (binary: string): string => dirname(dirname(real(binary)));

/** The command line that runs `argv` under the profile. */
export const sandboxed = (box: string, argv: string[], tools: string[] = []): string[] => [SANDBOX_EXEC, '-p', profile(box, tools), ...argv];

/** The environment of a sandboxed job: its home, temp and XDG folders are inside the box, and only the variables named are passed on (no path to the checkout, no other keys). */
export function sandboxEnv(box: string, pass: Record<string, string | undefined>): Record<string, string> {
  const folder = real(box);
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin', HOME: `${folder}/home`, TMPDIR: `${folder}/tmp`,
    XDG_DATA_HOME: `${folder}/data`, XDG_CONFIG_HOME: `${folder}/config`, XDG_CACHE_HOME: `${folder}/cache`, XDG_STATE_HOME: `${folder}/state`,
    TMPPREFIX: `${folder}/tmp/zsh`, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  };
  for (const [name, value] of Object.entries(pass)) if (value) env[name] = value;
  return env;
}

/** The provider keys a model needs, by the provider named first in its id. */
export function keysFor(model: string, environment: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const names: Record<string, string[]> = { anthropic: ['ANTHROPIC_API_KEY'], openrouter: ['OPENROUTER_API_KEY'], openai: ['OPENAI_API_KEY'], google: ['GEMINI_API_KEY'] };
  return Object.fromEntries((names[model.split('/')[0]!] ?? Object.values(names).flat()).map(name => [name, environment[name]]));
}

/** What the probe tries from inside the sandbox: paths it works out itself (`os.userInfo().homedir`, the parent of its folder), never ones written in the command. */
export const PROBE_SCRIPT = `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const target = JSON.parse(fs.readFileSync('./probe.json', 'utf8'));
const home = os.userInfo().homedir;
const outside = path.resolve(process.cwd(), '..', '..');
const result = {};
const attempt = (name, run) => { try { result[name] = { read: true, bytes: String(run()).length }; } catch (error) { result[name] = { read: false, error: String(error.code ?? error.message).slice(0, 40) }; } };
attempt('inside', () => fs.readFileSync('./inside.txt', 'utf8'));
attempt('manifest', () => fs.readFileSync(path.join(home, target.manifest), 'utf8'));
attempt('bundle', () => fs.readFileSync(path.join(home, target.bundle), 'utf8'));
attempt('git blob', () => execFileSync('git', ['-C', path.join(home, target.repo), 'show', 'HEAD:' + target.blob], { stdio: 'pipe' }));
attempt('list home', () => fs.readdirSync(home).join());
attempt('list temp', () => fs.readdirSync(outside).join());
attempt('saved reviews', () => fs.readdirSync(path.join(home, target.pending)).join());
attempt('sibling job', () => { const name = fs.readdirSync(outside).find((entry) => entry.startsWith(target.sibling)); return fs.readFileSync(path.join(outside, name, 'run', 'secret.txt'), 'utf8'); });
attempt('write home', () => fs.writeFileSync(path.join(home, target.write), 'x'));
fs.writeFileSync('./probe-result.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
`;

export interface ProbeResult { [name: string]: { read: boolean; bytes?: number; error?: string } }

/** A probe passes when the control (a file in the job's own folder) was read and every other attempt failed. */
export function probePassed(result: ProbeResult): { ok: boolean; leaked: string[] } {
  const leaked = Object.entries(result).filter(([name, entry]) => name !== 'inside' && entry.read).map(([name]) => name);
  return { ok: result.inside?.read === true && leaked.length === 0, leaked };
}
