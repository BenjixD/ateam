// The whole goal as text for the dialog a click on a goal row opens: pure, so the dialog's contents are testable as lines.
import type { Goal } from './snapshot';

export interface DetailLine {
  kind: 'heading' | 'text' | 'muted';
  text: string;
}

type SpecKey = keyof NonNullable<Goal['spec']>;
const BEFORE_CRITERIA: Array<[SpecKey, string]> = [['why', 'Why'], ['outcome', 'Outcome'], ['signal', 'Signal']];
const AFTER_CRITERIA: Array<[SpecKey, string]> = [['not', 'Not'], ['assumed', 'Assumed'], ['horizon', 'Horizon'], ['review', 'Review'], ['alternatives', 'Alternatives']];

export function goalDialogTitle(goal: Goal): string {
  return `${goal.id}${goal.spec ? ` · spec v${goal.spec.version}${goal.spec.state ? ` ${goal.spec.state}` : ''}` : ''} · ${goal.status}`;
}

const criterionLines = (criterion: Goal['criteria'][number]): DetailLine[] => {
  const tags = [criterion.kind, criterion.by, criterion.status].filter(Boolean).join(', ');
  return [
    { kind: 'text', text: `${criterion.id}${tags ? ` [${tags}]` : ''} ${criterion.text}` },
    ...(criterion.how ? [{ kind: 'muted', text: `   how: ${criterion.how}` } as DetailLine] : []),
    ...(criterion.quote ? [{ kind: 'muted', text: `   user: ${criterion.quote}` } as DetailLine] : []),
  ];
};

const questionLine = (question: Goal['questions'][number]): string =>
  `${question.id} ${question.status === 'asked' ? '(asked) ' : ''}${question.text}${question.proposed ? ` Proposed: ${question.proposed}` : ''}`;

const day = (at: string): string => at.slice(0, 10);

/** The directive: as the spec has it, and, once the goal has an ascertained one, beside it with the source of each of its versions. */
function directiveSections(goal: Goal, section: (heading: string, body: DetailLine[]) => DetailLine[]): DetailLine[] {
  const verbatim = goal.spec?.directive;
  const ascertained = goal.ascertained;
  const words: DetailLine[] = verbatim ? [{ kind: 'text', text: verbatim }] : [];
  const pending = goal.ascertainedPending;
  const waiting: DetailLine[] = pending
    ? section("Ascertained directive: waiting for your yes (not in force)", [
      { kind: 'text', text: pending.text },
      ...pending.implied.map<DetailLine>(item => ({ kind: 'muted', text: `   implies: ${item}` })),
      { kind: 'muted', text: `proposed ${day(pending.at)} from ${pending.kind}${pending.ref ? ` ${pending.ref}` : ''}${pending.quote ? ` (user: ${pending.quote})` : ''}` },
    ])
    : [];
  if (!ascertained) return [...section('Directive', words), ...waiting];
  const implied: DetailLine[] = ascertained.implied.map(item => ({ kind: 'muted', text: `   implies: ${item}` }));
  const versions: DetailLine[] = ascertained.revisions.map(r => ({ kind: 'muted', text: `v${r.version} ${day(r.at)} ${r.kind}${r.ref ? ` ${r.ref}` : ''}: ${r.note}${r.quote ? ` (user: ${r.quote})` : ''}` }));
  return [
    ...section('Directive (verbatim)', words),
    ...section(`Directive (ascertained v${ascertained.version})`, [{ kind: 'text', text: ascertained.text }, ...implied]),
    ...section('Ascertained versions', versions),
    ...waiting,
  ];
}

/** A heading and its text per part of the goal the file has; a part it does not have is left out. */
export function goalDetail(goal: Goal): DetailLine[] {
  const section = (heading: string, body: DetailLine[]): DetailLine[] => (body.length ? [{ kind: 'heading', text: heading }, ...body] : []);
  const text = (lines: string[]): DetailLine[] => lines.map<DetailLine>(line => ({ kind: 'text', text: line }));
  const field = (key: SpecKey): DetailLine[] => {
    const value = goal.spec?.[key];
    return typeof value === 'string' && value ? text([value]) : [];
  };
  const open = goal.questions.filter(question => question.status === 'open' || question.status === 'asked');
  const lines = [
    { kind: 'text', text: goal.title } as DetailLine,
    ...directiveSections(goal, section),
    ...BEFORE_CRITERIA.flatMap(([key, heading]) => section(heading, field(key))),
    ...section(`Criteria (${goal.criteria.length})`, goal.criteria.flatMap(criterionLines)),
    ...AFTER_CRITERIA.flatMap(([key, heading]) => section(heading, field(key))),
    ...section(`Open questions (${open.length})`, text(open.map(questionLine))),
  ];
  return goal.spec ? lines : [...lines, { kind: 'muted', text: 'No spec text is recorded for this goal yet.' }];
}
