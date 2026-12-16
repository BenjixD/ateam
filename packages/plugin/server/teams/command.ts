// `agent-teams templates list|show|copy`: what the CLI does with the built-in and the user's templates.
import { copyTemplate, findTemplate, listTemplates, templatesDir } from './templates';

const USAGE = 'Usage: agent-teams templates list | show <name> | copy <name> [--to <folder>] [--force] [--templates <folder>]\n';

export interface TemplatesOptions { to?: string; force?: boolean; templates?: string }

/** Runs one `templates` action. Returns the exit code and what to print; a failure is `{ code: 1, err }`. */
export function runTemplates(action: string, name: string | undefined, options: TemplatesOptions = {}): { code: number; out?: string; err?: string } {
  const dir = templatesDir(process.env, options.templates);
  try {
    if (action === 'list' && !name) {
      const { found, problems } = listTemplates(dir);
      const lines = found.map(f => `${f.template.name}  [${f.source}]  ${f.template.description || '(no description)'}`);
      return { code: 0, out: [...lines, ...problems.map(p => `not usable: ${p}`)].join('\n') + '\n' };
    }
    if (action === 'show' && name) return { code: 0, out: findTemplate(name, dir).text };
    if (action === 'copy' && name) return { code: 0, out: `${copyTemplate(name, { to: options.to, force: options.force, dir })}\n` };
  } catch (error) {
    return { code: 1, err: `${(error as Error).message}\n` };
  }
  return { code: 2, err: USAGE };
}
