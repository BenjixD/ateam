// The whole goal as text for the dialog a click on a goal row opens: pure, so the dialog's contents are testable as lines.
import type { Goal } from './snapshot';

export interface DetailLine {
  kind: 'heading' | 'text' | 'muted';
  text: string;
}

const SPEC_SECTIONS: Array<[keyof NonNullable<Goal['spec']>, string]> = [
  ['directive', 'Directive'],
  ['why', 'Why'],
  ['outcome', 'Outcome'],
  ['signal', 'Signal'],
];
const AFTER_CRITERIA: Array<[keyof NonNullable<Goal['spec']>, string]> = [
  ['not', 'Not'],
  ['assumed', 'Assumed'],
  ['horizon', 'Horizon'],
  ['review', 'Review'],
];

export function goalDialogTitle(goal: Goal): string {
  return `${goal.id}${goal.spec ? ` · spec v${goal.spec.version}${goal.spec.state ? ` ${goal.spec.state}` : ''}` : ''} · ${goal.status}`;
}

const criterionLine = (criterion: Goal['criteria'][number]): string => {
  const tags = [criterion.kind, criterion.by].filter(Boolean).join(', ');
  return `${criterion.id}${tags ? ` [${tags}]` : ''} ${criterion.text}${criterion.status ? ` (${criterion.status})` : ''}`;
};

/** A heading and its text per part of the goal the file has; a part it does not have is left out. */
export function goalDetail(goal: Goal): DetailLine[] {
  const section = (heading: string, body: string[]): DetailLine[] => (body.length ? [{ kind: 'heading', text: heading }, ...body.map<DetailLine>(text => ({ kind: 'text', text }))] : []);
  const spec = goal.spec as Record<string, unknown> | undefined;
  const field = (key: string): string[] => (typeof spec?.[key] === 'string' ? [spec[key] as string] : []);
  const open = goal.questions.filter(question => question.status === undefined || question.status === 'open');
  const lines = [
    { kind: 'text', text: goal.title } as DetailLine,
    ...SPEC_SECTIONS.flatMap(([key, heading]) => section(heading, field(key))),
    ...section(`Criteria (${goal.criteria.length})`, goal.criteria.map(criterionLine)),
    ...AFTER_CRITERIA.flatMap(([key, heading]) => section(heading, field(key))),
    ...section(
      `Open questions (${open.length})`,
      open.map(question => `${question.key ? `${question.key} ` : ''}${question.text}${question.proposed ? ` Proposed: ${question.proposed}` : ''}`),
    ),
  ];
  return goal.spec ? lines : [...lines, { kind: 'muted', text: 'No spec text is recorded for this goal yet.' }];
}
