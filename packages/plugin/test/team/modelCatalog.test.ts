import { describe, expect, test } from 'vitest';
import type { PaseoApi } from '@getpaseo/client';
import { ModelCatalog } from '../../server/team/modelCatalog';

const SONNET = 'opencode-team/anthropic/claude-sonnet-5-5';

/** A catalog that answers as the daemon does: a list per provider, which a test changes between looks. */
function daemon(lists: Record<string, string[] | Error>) {
  const asked: string[] = [];
  const api = { providers: { listModels: async (provider: string) => {
    asked.push(provider);
    const list = lists[provider];
    if (list instanceof Error) throw list;
    return { provider, models: (list ?? []).map(id => ({ id, label: id })) };
  } } } as unknown as PaseoApi;
  return { api, asked, lists };
}

describe('ModelCatalog (G7 C3): a model that is gone from the catalog is found by looking', () => {
  let clock = 0;
  const catalog = () => new ModelCatalog({ now: () => clock });

  test('a model in the list is offered; one that is not is only suspected until a second fresh list 30 s later also lacks it', async () => {
    clock = 1_000;
    const d = daemon({ opencode: ['openrouter/anthropic/claude-sonnet-5.5'] });
    const c = catalog();
    expect(await c.check(d.api, SONNET)).toBe('unknown');
    expect(c.gone(SONNET)).toBe(false);
    clock += 10_000;
    expect(await c.check(d.api, SONNET)).toBe('unknown');
    expect(d.asked).toHaveLength(1);
    clock += 25_000;
    expect(await c.check(d.api, SONNET)).toBe('unknown');
    clock += 30_000;
    expect(await c.check(d.api, SONNET)).toBe('missing');
    expect(c.gone('opencode/anthropic/claude-sonnet-5-5')).toBe(true);
    expect(await c.check(d.api, 'opencode-team/openrouter/anthropic/claude-sonnet-5.5')).toBe('offered');
  });

  test('the start-up race: a list that is empty or fails says nothing, and a model that shows up in the next list was never gone', async () => {
    clock = 0;
    const d = daemon({ opencode: [] });
    const c = catalog();
    expect(await c.check(d.api, SONNET)).toBe('unknown');
    d.lists.opencode = new Error('daemon starting');
    clock += 120_000;
    expect(await c.check(d.api, SONNET)).toBe('unknown');
    d.lists.opencode = ['openrouter/x/y'];
    clock += 120_000;
    expect(await c.check(d.api, SONNET)).toBe('unknown');
    d.lists.opencode = ['anthropic/claude-sonnet-5-5'];
    clock += 120_000;
    expect(await c.check(d.api, SONNET)).toBe('offered');
    expect(c.gone(SONNET)).toBe(false);
  });

  test('a model that was missing and is offered again is no longer gone, and one miss afterwards starts the count again', async () => {
    clock = 0;
    const d = daemon({ opencode: ['openrouter/x/y'] });
    const c = catalog();
    await c.check(d.api, SONNET);
    clock += 70_000;
    expect(await c.check(d.api, SONNET)).toBe('missing');
    d.lists.opencode = ['anthropic/claude-sonnet-5-5'];
    clock += 70_000;
    expect(await c.check(d.api, SONNET)).toBe('offered');
    expect(c.gone(SONNET)).toBe(false);
    d.lists.opencode = ['openrouter/x/y'];
    clock += 70_000;
    expect(await c.check(d.api, SONNET)).toBe('unknown');
  });

  test('providers whose ids are not the plain provider/model, and strings that name no model, are not looked up', async () => {
    const d = daemon({ claude: [], codex: [] });
    const c = catalog();
    for (const provider of ['claude/claude-sonnet-5-5', 'codex/gpt-5.5', 'opencode', 'opencode/just-a-name', '']) expect(await c.check(d.api, provider), provider).toBe('unknown');
    expect(d.asked).toEqual([]);
  });
});
