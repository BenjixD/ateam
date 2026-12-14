import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describeLinks, linksOf, renderCharter, renderHierarchy } from '../../server/projects/charterView';
import { parseTemplate } from '../../server/teams/format';
import { buildCharter } from '../../server/teams';

const fullTeam = () => parseTemplate(readFileSync(fileURLToPath(new URL('../../templates/full-team.md', import.meta.url)), 'utf8')).template!;

describe('renderHierarchy', () => {
  test('draws the user\'s example: groups collapsed, checkers shown as "checked by"', () => {
    expect(renderHierarchy(buildCharter(fullTeam()))).toBe([
      'user',
      '└─ orchestrator',
      '   ├─ coder-1..3  (checked by reviewer-1..2)',
      '   ├─ researcher  (checked by research-adversary)',
      '   ├─ communicator',
      '   └─ watcher',
    ].join('\n'));
  });
});

describe('destinations in the charter section', () => {
  const render = (destinations?: Parameters<typeof buildCharter>[0]['destinations']) => renderCharter(buildCharter({ ...fullTeam(), destinations: destinations ?? {} })).join('\n');

  test('none approved: the communicator only drafts', () => {
    expect(render()).toContain('- none approved: the communicator only drafts, nothing is posted.');
  });

  test('approved ones are listed per service', () => {
    const text = render({ slack: { channels: ['#eng'], dm: false }, jira: { epic: 'ABC-12' } });
    expect(text).toContain('- Slack: channels #eng; dm no');
    expect(text).toContain('- Jira: epic ABC-12');
    expect(text).not.toContain('none approved');
  });
});

describe('linksOf', () => {
  const template = (members: string) => parseTemplate(`---\nformat: 1\nname: t\napproval: everywhere\n---\n${members}`).template!;
  const charter = buildCharter(template([
    '## coder x2\nrole: Codes\n',
    '## designer\nrole: Designs\ntalks-to: coder\n',
    '## reviewer\nrole: Reviews\nchecks: coder-1\n',
    '## scribe\nrole: Writes\n',
  ].join('\n')));

  test('a reviewer and what it checks, in both directions', () => {
    expect(linksOf(charter, 'reviewer')).toEqual(['coder-1']);
    expect(linksOf(charter, 'coder-1')).toEqual(['designer', 'reviewer']);
    expect(linksOf(charter, 'coder-2')).toEqual(['designer']);
  });

  test('a talks-to pair is symmetric, whichever side declared it, and a group id covers its members', () => {
    expect(linksOf(charter, 'designer')).toEqual(['coder-1', 'coder-2']);
    expect(linksOf(charter, 'coder-2')).toContain('designer');
  });

  test('a member with no links has only the orchestrator, and an unknown label has none', () => {
    expect(linksOf(charter, 'scribe')).toEqual([]);
    expect(describeLinks(charter, 'scribe')).toBe('orchestrator');
    expect(linksOf(charter, 'ghost')).toEqual([]);
    expect(describeLinks(charter, 'coder-1')).toBe('orchestrator, designer, reviewer');
  });

  test('a charter saved before talks-to existed has no talksTo and still works', () => {
    const old = buildCharter(template('## a\nrole: A\n\n## b\nrole: B\nchecks: a\n'));
    old.members.forEach(m => { delete m.talksTo; });
    expect(linksOf(old, 'a')).toEqual(['b']);
  });
});
