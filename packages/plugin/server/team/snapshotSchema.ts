// The runtime form of snapshot.json's schema 1 (snapshotFile.ts has the types, docs/snapshot.md the prose). It is strict: a field the
// writer adds that is not here fails the drift test, and so does a field here that the types do not have, in both directions.
import { z } from 'zod';
import { SNAPSHOT_SCHEMA, type SnapshotFile } from './snapshotFile';

const iso = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
const count = z.number().int().nonnegative();

const usage = z.strictObject({
  label: z.string(),
  turns: z.number().nonnegative(),
  activeMs: z.number().nonnegative(),
  toolCalls: z.number().nonnegative(),
  tokens: z.strictObject({ input: count, output: count, reasoning: count, cacheRead: count, cacheWrite: count }).optional(),
  usd: z.number().nonnegative().optional(),
  partial: z.literal(true).optional(),
});

const decision = z.strictObject({ id: z.string(), text: z.string(), at: z.string() });
const followUp = z.strictObject({ id: z.string(), text: z.string(), for: z.string().optional(), at: z.string() });

export const snapshotSchema = z.strictObject({
  schema: z.literal(SNAPSHOT_SCHEMA),
  generatedAt: iso,
  team: z.strictObject({ id: z.string(), name: z.string(), orchestratorSessionId: z.string().optional() }),
  members: z.array(z.strictObject({
    label: z.string(),
    role: z.string().optional(),
    state: z.enum(['active', 'retired', 'planned']),
    agent: z.enum(['running', 'idle', 'closed', 'error', 'initializing', 'archived', 'unknown']).optional(),
    task: z.strictObject({ id: z.string(), state: z.string(), title: z.string().optional() }).optional(),
    openTasks: count,
    lastActiveAt: iso.optional(),
    paneSessionId: z.string().optional(),
    worktree: z.string().optional(),
    branch: z.string().optional(),
    pr: z.string().optional(),
  })),
  trackedPRs: z.array(z.strictObject({
    url: z.string(),
    repo: z.string(),
    number: z.number().int().positive(),
    member: z.string(),
    source: z.enum(['recorded', 'artifact', 'message']),
    taskId: z.string().optional(),
  })),
  needsYou: z.strictObject({
    permissions: z.array(z.strictObject({ member: z.string().optional(), text: z.string() })),
    decisions: z.array(decision),
    questions: z.array(z.strictObject({
      goal: z.string(), id: z.string(), text: z.string(), proposed: z.string(),
      cost: z.enum(['high', 'med', 'low']), needAt: z.string().optional(), status: z.enum(['open', 'asked']),
    })),
    followUps: z.array(followUp),
  }),
  teamRecords: z.strictObject({ decisions: z.array(decision), followUps: z.array(followUp) }),
  goals: z.array(z.strictObject({
    id: z.string(),
    text: z.string(),
    title: z.string(),
    status: z.enum(['active', 'done']),
    doneAt: iso.optional(),
    specVersion: z.number().int().positive().optional(),
    specState: z.enum(['proposed', 'approved']).optional(),
    criteria: z.array(z.strictObject({
      id: z.string(),
      kind: z.enum(['signal', 'grader', 'human']).optional(),
      by: z.enum(['user', 'approved', 'draft']),
      text: z.string(),
      how: z.string().optional(),
      quote: z.string().optional(),
      status: z.enum(['met', 'unmet', 'partial']).optional(),
    })),
    spec: z.strictObject({
      directive: z.string().optional(),
      why: z.string().optional(),
      outcome: z.string().optional(),
      signal: z.string().optional(),
      not: z.string().optional(),
      assumed: z.string().optional(),
      horizon: z.string().optional(),
      review: z.string().optional(),
      alternatives: z.string().optional(),
    }).optional(),
    ascertained: z.strictObject({
      version: z.number().int().positive(),
      text: z.string(),
      implied: z.array(z.string()).optional(),
      revisions: z.array(z.strictObject({
        version: z.number().int().positive(), at: iso, kind: z.string(), ref: z.string().optional(), quote: z.string().optional(), note: z.string(),
      })),
    }).optional(),
    ascertainedPending: z.strictObject({
      text: z.string(),
      implied: z.array(z.string()).optional(),
      kind: z.string(), ref: z.string().optional(), quote: z.string().optional(), at: iso,
    }).optional(),
    questions: z.array(z.strictObject({
      id: z.string(), key: z.string(), text: z.string(), proposed: z.string(),
      status: z.enum(['open', 'asked', 'answered', 'assumed', 'dropped']), answer: z.string().optional(),
    })),
  })),
  mergeOrder: z.array(z.string()),
  cost: z.strictObject({
    members: z.array(usage),
    orchestrator: usage.optional(),
    totalUsd: z.number().nonnegative().optional(),
    budget: z.strictObject({ usd: z.number().nonnegative(), goal: z.string() }).optional(),
    today: z.strictObject({
      day: z.string().regex(/^\d{4}-\d\d-\d\d$/), usd: z.number().nonnegative(), budgetUsd: z.number().nonnegative(),
      counts: z.enum(['all', 'autonomous']), lowerBound: z.boolean().optional(),
    }).optional(),
  }),
});

// Both ways, at compile time: what the schema accepts is what the types say, and the other way round.
type Infer = z.infer<typeof snapshotSchema>;
const _typesFit: SnapshotFile = {} as Infer;
const _schemaFits: Infer = {} as SnapshotFile;
void _typesFit;
void _schemaFits;
