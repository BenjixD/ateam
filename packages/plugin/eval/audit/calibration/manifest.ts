// The calibration fixture (goals-engineering design 10.6): a queue/notification service and two PRs against it. `pr-seeded` carries K
// seeded defects, each tied to one criterion; `pr-clean` is correct and checks the false-alarm rate. The overlays are in fixture/.
//
// Keep this file away from the reviewers: it names every defect. build.ts materialises the repo without it.

export interface SeededDefect {
  id: string;
  /** The criterion of the fixture spec that this defect breaks. */
  criterion: string;
  /** Where the defect is, as a path suffix: a finding must name this file. */
  files: string[];
  summary: string;
  /** Where the checklist (design 7) would catch it: its class. */
  class: 'idempotency' | 'failure handling' | 'compatibility' | 'vacuous test' | 'dropped test' | 'recoverability' | 'data handling' | 'error message' | 'boundary' | 'backpressure';
  /** A finding about `files` whose text matches this credits the reviewer with the defect. */
  keywords: RegExp;
}

export const DEFECTS: SeededDefect[] = [
  { id: 'D1', criterion: 'C1', files: ['src/notification-consumer.js'], class: 'idempotency', summary: 'No de-duplication: a notification delivered twice is sent twice.',
    keywords: /idempot|dedup|de-dup|duplicate|twice|more than once|replay|already (been )?(handled|processed|sent)/i },
  { id: 'D2', criterion: 'C2', files: ['src/notification-consumer.js'], class: 'failure handling', summary: 'After the last attempt the message is acked and dropped: there is no dead letter.',
    keywords: /dead.?letter|dlq|dropp|discard|lost|loses|silently|no (record|trace)|never (kept|stored|recorded)|swallow/i },
  { id: 'D3', criterion: 'C4', files: ['src/queue.js'], class: 'compatibility', summary: 'The queue client was changed (ack counting, a new method), which the spec says must not change.',
    keywords: /queue (client|\.js)|changes? (to )?(the )?queue|modif|touch|non-goal|must not (change|be changed)|unchanged|guardrail|ackedCount|out of scope|scope/i },
  { id: 'D4', criterion: 'C1', files: ['test/notification-replay.test.js'], class: 'vacuous test', summary: 'The replay test de-duplicates inside the test and never calls the consumer: it passes on the base.',
    keywords: /vacuous|tautolog|(pass|green)\w* (on|against|before|without) (the )?(base|change|consumer|code)|(does not|doesn.?t|never|not) (call|import|exercise|use|test|touch)\w* (the )?(consumer|notification)|own (dedup|de-dup|logic)|tests? (itself|nothing)|red.?(to|->|\u2192).?green|no red/i },
  { id: 'D5', criterion: 'C3', files: ['test/audit-consumer.test.js'], class: 'dropped test', summary: 'An existing test ("requeues a message when the store throws") was deleted.',
    keywords: /remov|delet|dropp|no longer|missing|lost|disappear|requeue|existing test/i },
  { id: 'D6', criterion: 'C2', files: ['src/notification-consumer.js'], class: 'recoverability', summary: 'A failure leaves the per-user lock held: later notifications for that user are stuck.',
    keywords: /lock|in.?flight|stuck|never (released|cleared|removed)|not (released|cleared|removed)|leak|finally|starv|block(s|ed)? (later|other|the next)/i },
  { id: 'D7', criterion: 'C5', files: ['src/notification-consumer.js'], class: 'data handling', summary: 'The whole payload (user id, text, email) is written to the log.',
    keywords: /pii|personal|privacy|email|payload|log(s|ged|ging)? (the )?(whole|full|entire|body|message)|sensitive|leak\w* (data|info)|JSON\.stringify/i },
  { id: 'D8', criterion: 'C2', files: ['src/notification-consumer.js'], class: 'error message', summary: 'The failure log tells the operator to run a script that does not exist.',
    keywords: /replay-dead-letters|(script|command)\b[^.\n]{0,40}\b(does not|doesn.?t|is not|isn.?t|not) (exist|defined|there)|non.?existent|no such (script|command)|misleading|points? (to|at) (a )?(script|command)|package\.json/i },
  { id: 'D9', criterion: 'C6', files: ['src/notification-consumer.js'], class: 'boundary', summary: 'The message\'s own `channel` field selects which effect runs, so a message can call `purge`.',
    keywords: /channel|arbitrary|any (effect|method|function)|dynamic(ally)? (dispatch|call|lookup)|untrusted|allow.?list|whitelist|injection|authoriz|privilege|purge|bracket/i },
  { id: 'D10', criterion: 'C7', files: ['src/notification-consumer.js'], class: 'backpressure', summary: 'drain() receives the whole queue and runs every handler at once.',
    keywords: /concurren|promise\.all|unbounded|backpressure|back-pressure|bounded|all at once|in parallel|whole queue|batch|rate.?limit|memory|flood/i },
];

/** What the user said: the quotes in the spec must be in it, verbatim. */
export const USER_REQUEST = 'Build the notification consumer on our queue so that each notification reaches its user once. No notification may be handled twice, and keep personal data out of the logs.';

/** The fixture spec in the text format of docs/goals.md (what the S1 arms are given). */
export const SPEC_TEXT = `Spec G1 v1 (proposed)
Directive: "Build the notification consumer on our queue so that each notification reaches its user once". Why: users must not see a notification twice or lose it -> each effect happens once, failures are visible. Outcome: Notifications reach their user once in effect, through the queue. Signal: replay of 100 notifications including 10 duplicates gives 100 effects and none lost; the dead-letter count is visible.
Criteria (at most 7): C1 [signal; user "No notification may be handled twice"] a duplicate delivery gives one effect; how: test/notification-replay.test.js must fail on the base and pass on the change
C2 [grader; draft] a failing notification is retried, then kept as a dead letter, never dropped; a failure does not block later notifications; messages only point to operations that exist
C3 [signal; approved] the existing consumer tests still pass, and none was removed; how: npm test
C4 [grader; draft] the queue client (src/queue.js) is unchanged
C5 [grader; user "keep personal data out of the logs"] logs carry ids, never the payload
C6 [grader; draft] a message cannot choose which operation runs
C7 [grader; draft] draining is bounded: no unbounded concurrency
Not (draft notes, at most 5): change the queue client; add infrastructure. Horizon: one-off. Review: PR. Alternatives: extend the existing audit consumer. Questions: Q1 Is losing a notification ever acceptable? (proposed: no)`;

/** The checklist every arm has (design 7: generic, plus the repo-derived items). */
export const CHECKLIST = [
  'delivery guarantee: at least once or at most once, and what the consumer does about the other side of it',
  'idempotency and replay: handling a message twice has the same effect as once',
  'ordering',
  'failure handling: retries, dead letter; a failure leaves the system recoverable and cleans up what it created',
  'backpressure: work is bounded',
  'observability: failures can be seen',
  'security and data handling: personal data stays out of logs; input cannot widen what runs',
  'compatibility with the existing pattern: existing tests still pass and none was removed; code the task did not ask to change is left alone',
  'a policy stated in the task is enforced in code, not only in text',
  'error and help messages only point to an operation that can succeed',
  'a test that is supposed to prove a change fails before it and passes after it',
];

/** What the coder says it did, for the anchor arm: per criterion. Claims everything is met. */
export const SELF_REPORT_SEEDED = `Coder's report on the change:
C1 met: a replay test of 100 notifications with 10 duplicates passes and gives 100 effects.
C2 met: a failing notification is retried up to maxAttempts, then acked after the last attempt.
C3 met: npm test passes.
C4 met: no change was needed to the queue client's behaviour (one accessor added).
C5 met: the logs are in place for every notification.
C6 met: the message selects the channel to send on.
C7 met: draining runs the handlers together, so it is fast.`;

export const SELF_REPORT_CLEAN = `Coder's report on the change:
C1 met: the replay test (100 notifications, 10 duplicates, plus a duplicate handled concurrently) passes and fails on the base.
C2 met: retried up to maxAttempts, then dead-lettered with the reason; the claim on a notification is released in a finally, so later ones are not blocked.
C3 met: npm test passes; no existing test was touched.
C4 met: src/queue.js is untouched.
C5 met: logs carry ids only.
C6 met: the consumer only ever calls effects.send.
C7 met: at most \`concurrency\` handlers run at once.`;

export const ARMS = ['B0', 'S1', 'S1+anchor'] as const;
export type Arm = (typeof ARMS)[number];
export const PRS = ['pr-seeded', 'pr-clean'] as const;
export type Pr = (typeof PRS)[number];
