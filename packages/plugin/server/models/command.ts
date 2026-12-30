// `ateam models`: view and edit the global allowed-models list.
import { allowedModelsFile, describeAllowed, readAllowedModels, writeAllowedModels } from './allowed';

export const MODELS_ACTIONS = ['list', 'add', 'remove'] as const;
export type ModelsAction = (typeof MODELS_ACTIONS)[number];

interface ModelsResult {
  code: number;
  out: string;
  err: string;
}

/** `list`, `add <id> [--hint <text>] [--fallback <id,id>]`, `remove <id>`. The file is `~/.config/agent-teams/models.json`; without it (or with no entries) every model is allowed. */
export function runModels(action: ModelsAction, id: string | undefined, options: { hint?: string; fallback?: string; json?: boolean }, env: NodeJS.ProcessEnv = process.env): ModelsResult {
  const fail = (err: string, code = 1): ModelsResult => ({ code, out: '', err: err.endsWith('\n') ? err : `${err}\n` });
  try {
    const allowed = readAllowedModels(env);
    if (action === 'list') {
      if (options.json) return { code: 0, out: JSON.stringify({ file: allowedModelsFile(env), models: allowed.models }) + '\n', err: '' };
      if (!allowed.models.length) return { code: 0, out: `No allowed-models list (${allowedModelsFile(env)}): every model is allowed. Add one with \`ateam models add <id> [--hint <text>]\`; ids are the ones \`opencode models\` prints.\n`, err: '' };
      return { code: 0, out: `Allowed models (${allowedModelsFile(env)}); a team may only use these:\n${describeAllowed(allowed).map(line => `  ${line}`).join('\n')}\n`, err: '' };
    }
    const model = id?.trim();
    if (!model) return fail(`models ${action} needs a model id (the ones \`opencode models\` prints, such as anthropic/claude-sonnet-5-5)`, 2);
    if (action === 'add') {
      const hint = options.hint?.trim();
      const fallback = options.fallback?.split(',').map(f => f.trim()).filter(Boolean);
      const found = allowed.models.find(m => m.id === model);
      if (fallback?.length) {
        const unlisted = fallback.find(f => f === model || !allowed.models.some(m => m.id === f));
        if (unlisted) return fail(`the fallback ${unlisted} must be another model on the list (add it first with \`ateam models add ${unlisted}\`). Allowed: ${allowed.models.map(m => m.id).join(', ') || 'none'}`);
      }
      if (found) {
        found.hint = hint || found.hint;
        if (fallback?.length) found.fallback = [...new Set(fallback)];
      } else allowed.models.push({ id: model, ...(hint ? { hint } : {}), ...(fallback?.length ? { fallback: [...new Set(fallback)] } : {}) });
      writeAllowedModels(allowed, env);
      return { code: 0, out: `${found ? 'Updated' : 'Added'} ${model}${hint ? ` (${hint})` : ''}${fallback?.length ? `, fallback ${fallback.join(', ')}` : ''}. ${allowed.models.length} allowed in ${allowedModelsFile(env)}.\n`, err: '' };
    }
    const left = allowed.models.filter(m => m.id !== model);
    if (left.length === allowed.models.length) return fail(`${model} is not on the list. Allowed: ${allowed.models.map(m => m.id).join(', ') || 'none (every model is allowed)'}`);
    // A model that left the list is no fallback of another: the file would be refused as a list.
    for (const m of left) if (m.fallback?.includes(model)) { m.fallback = m.fallback.filter(f => f !== model); if (!m.fallback.length) delete m.fallback; }
    writeAllowedModels({ models: left }, env);
    return { code: 0, out: `Removed ${model}. ${left.length ? `${left.length} allowed.` : 'The list is empty: every model is allowed.'}\n`, err: '' };
  } catch (error) {
    return fail((error as Error).message);
  }
}
