import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { classify, classifyForMember, decide, DEFAULT_RULES, isExternalRead, isKnownRead, mcpIdentity, readsOpen, rulesOf, teamToolOf, type PolicyProvider, type PolicyRequest, type PolicyClass, type PolicyRules } from '../../server/team/policy';
import { isGhWrite, isProcessListing, isReadOnlyShell } from '../../server/team/shellCommands';
import type { ApprovalMode, Charter } from '../../server/model';

const PROVIDERS: PolicyProvider[] = ['opencode', 'claude', 'codex'];
const ROLES: PolicyClass[] = ['orchestrator', 'communicator', 'member'];
const MODES: ApprovalMode[] = ['autopilot', 'supervised', 'manual'];

const rules = (extra: Partial<PolicyRules> = {}): PolicyRules => ({ ...DEFAULT_RULES, externalRead: ['*_search*', '*read*'], ...extra });

/** One request of each kind, in the shape each provider raises it (spikes S3 and S5, and phase 4's live check). */
const requests: Record<string, Record<PolicyProvider, PolicyRequest>> = {
  shell: {
    opencode: { name: 'shell', kind: 'tool', description: 'npm test' },
    claude: { name: 'Bash', kind: 'tool', input: { command: 'npm test' } },
    codex: { name: 'CodexBash', kind: 'tool', input: { command: "/bin/zsh -lc 'npm test'" }, title: "Run command: /bin/zsh -lc 'npm test'" },
  },
  edit: {
    opencode: { name: 'edit', kind: 'tool' },
    claude: { name: 'Edit', kind: 'tool', input: { file_path: '/x' } },
    codex: { name: 'CodexFileChange', kind: 'tool' },
  },
  'own push and pull request': {
    opencode: { name: 'shell', kind: 'tool', description: 'git push origin HEAD && gh pr create --title t --body b' },
    claude: { name: 'Bash', kind: 'tool', input: { command: 'git push origin HEAD && gh pr create --title t --body b' } },
    codex: { name: 'CodexBash', kind: 'tool', input: { command: 'gh pr create --title t --body b' } },
  },
  'another MCP tool': {
    opencode: { name: 'gdrive_search_files', kind: 'tool' },
    claude: { name: 'mcp__gdrive__search_files', kind: 'tool', mcp: { server: 'gdrive', tool: 'search_files' } },
    codex: { name: 'gdrive.search_files', kind: 'tool' },
  },
};

const external: Record<string, Record<PolicyProvider, PolicyRequest>> = {
  'slack post': {
    opencode: { name: 'slack_slack_send_message', kind: 'tool' },
    claude: { name: 'mcp__plugin_sigma-engineering_slack__slack_send_message', kind: 'tool', mcp: { server: 'plugin_sigma-engineering_slack', tool: 'slack_send_message' } },
    codex: { name: 'slack.slack_send_message', kind: 'tool' },
  },
  'atlassian write': {
    opencode: { name: 'atlassian_createJiraIssue', kind: 'tool' },
    claude: { name: 'mcp__claude_ai_Atlassian__createJiraIssue', kind: 'tool' },
    codex: { name: 'atlassian.createJiraIssue', kind: 'tool' },
  },
  'gh pr comment': {
    opencode: { name: 'shell', kind: 'tool', description: 'gh pr comment 12 --body "looks good"' },
    claude: { name: 'Bash', kind: 'tool', input: { command: 'gh pr comment 12 --body "looks good"' } },
    codex: { name: 'CodexBash', kind: 'tool', input: { command: "/bin/zsh -lc 'gh pr comment 12 --body hi'" } },
  },
};

const externalRead: Record<PolicyProvider, PolicyRequest> = {
  opencode: { name: 'slack_slack_search_public', kind: 'tool' },
  claude: { name: 'mcp__plugin_sigma-engineering_slack__slack_search_public', kind: 'tool', mcp: { server: 'plugin_sigma-engineering_slack', tool: 'slack_search_public' } },
  codex: { name: 'slack.slack_search_public', kind: 'tool' },
};

const teamTool: Record<PolicyProvider, PolicyRequest> = {
  opencode: { name: 'paseo_task_send', kind: 'tool' },
  claude: { name: 'mcp__paseo__task_send', kind: 'tool', mcp: { server: 'paseo', tool: 'task_send' } },
  codex: { name: 'paseo.approve_team', kind: 'tool' },
};

const action = (mode: ApprovalMode, role: PolicyClass) => (mode === 'autopilot' ? 'allow' : mode === 'manual' ? 'user' : role === 'orchestrator' ? 'user' : 'allow');

describe('the policy table: mode x role x provider x kind', () => {
  for (const mode of MODES) for (const role of ROLES) for (const provider of PROVIDERS) {
    const who = `${mode} / ${role} / ${provider}`;
    const base = rules({ approval: mode });

    test.each(Object.entries(requests))(`${who}: %s`, (_name, byProvider) => {
      expect(decide(byProvider[provider], { provider, policyClass: role }, base).action).toBe(action(mode, role));
    });

    test(`${who}: a team tool is allowed (approve_team is gated inside the tool)`, () => {
      expect(decide(teamTool[provider], { provider, policyClass: role }, base).action).toBe('allow');
    });

    test(`${who}: a plan, a question and a mode change are the user's`, () => {
      for (const kind of ['plan', 'question', 'mode'] as const) {
        expect(decide({ name: 'ExitPlanMode', kind }, { provider, policyClass: role }, base).action).toBe('user');
      }
    });

    test(`${who}: an external read (external-read glob) is allowed`, () => {
      expect(decide(externalRead[provider], { provider, policyClass: role }, base).action).toBe('allow');
    });

    test.each(Object.entries(external))(`${who}: %s`, (_name, byProvider) => {
      const verdict = decide(byProvider[provider], { provider, policyClass: role }, base);
      expect(verdict.action).toBe(role === 'member' ? 'deny' : 'user');
      if (verdict.action === 'deny') expect(verdict.message).toMatch(/only the communicator/);
    });
  }
});

describe('external posting', () => {
  const post = external['slack post'];
  const granted = { slack: { channels: ['#eng'] } };

  test('external: auto lets the communicator post where the user approved a destination, and only there', () => {
    for (const provider of PROVIDERS) {
      const who = { provider, policyClass: 'communicator' as const };
      expect(decide(post[provider], who, rules({ external: 'auto', destinations: granted })).action).toBe('allow');
      expect(decide(post[provider], who, rules({ external: 'auto' })).action).toBe('user');
      expect(decide(post[provider], who, rules({ external: 'auto', destinations: { jira: { project: 'ENG' } } })).action).toBe('user');
      expect(decide(external['atlassian write'][provider], who, rules({ external: 'auto', destinations: { jira: { project: 'ENG' } } })).action).toBe('allow');
      expect(decide(post[provider], who, rules({ external: 'ask', destinations: granted })).action).toBe('user');
    }
  });

  test('auto never frees anyone else: members are denied and the orchestrator is asked', () => {
    const auto = rules({ external: 'auto', approval: 'autopilot', destinations: { ...granted, github: { comments: true } } });
    for (const provider of PROVIDERS) {
      expect(decide(post[provider], { provider, policyClass: 'member' }, auto).action).toBe('deny');
      expect(decide(post[provider], { provider, policyClass: 'orchestrator' }, auto).action).toBe('user');
      expect(decide(external['gh pr comment'][provider], { provider, policyClass: 'member' }, auto).action).toBe('deny');
      expect(decide(external['gh pr comment'][provider], { provider, policyClass: 'orchestrator' }, auto).action).toBe('user');
      expect(decide(external['gh pr comment'][provider], { provider, policyClass: 'communicator' }, auto).action).toBe('allow');
    }
  });

  test('gh comments need a github destination for auto', () => {
    const who = { provider: 'claude' as const, policyClass: 'communicator' as const };
    expect(decide(external['gh pr comment'].claude, who, rules({ external: 'auto', destinations: granted })).action).toBe('user');
    expect(decide(external['gh pr comment'].claude, who, rules({ external: 'auto', destinations: { github: { repo: 'o/r' } } })).action).toBe('allow');
  });

  test('the servers are the charter\'s external-tools, matched by name in any of the three namings', () => {
    const custom = rules({ externalTools: ['linear'], externalRead: [] });
    const linear: Record<PolicyProvider, PolicyRequest> = {
      opencode: { name: 'linear_create_issue', kind: 'tool' },
      claude: { name: 'mcp__linear__create_issue', kind: 'tool' },
      codex: { name: 'linear.create_issue', kind: 'tool' },
    };
    for (const provider of PROVIDERS) {
      expect(decide(linear[provider], { provider, policyClass: 'member' }, custom).action).toBe('deny');
      expect(decide(post[provider], { provider, policyClass: 'member' }, custom).action).toBe('allow');
    }
  });

  test('an external read for the orchestrator or a member is allowed; a write that merely resembles one is not', () => {
    const read = rules({ externalRead: ['*_get*', 'getJira*'] });
    expect(decide({ name: 'atlassian_getJiraIssue', kind: 'tool' }, { provider: 'opencode', policyClass: 'member' }, read).action).toBe('allow');
    expect(decide({ name: 'atlassian_createJiraIssue', kind: 'tool' }, { provider: 'opencode', policyClass: 'member' }, read).action).toBe('deny');
  });
});

describe('a team with no charter', () => {
  test('gets the defaults: supervised, slack and atlassian external, external: ask', () => {
    expect(rulesOf(undefined)).toMatchObject({ approval: 'supervised', external: 'ask', externalTools: ['slack', 'atlassian'], externalRead: [] });
    expect(decide(external['slack post'].claude, { provider: 'claude', policyClass: 'member' }, rulesOf(undefined)).action).toBe('deny');
    expect(decide(requests.shell.claude, { provider: 'claude', policyClass: 'orchestrator' }, rulesOf(undefined)).action).toBe('user');
    expect(decide(requests.shell.claude, { provider: 'claude', policyClass: 'member' }, rulesOf(undefined)).action).toBe('allow');
  });

  test('rulesOf reads a charter', () => {
    const charter = { approval: 'manual', external: 'auto', externalTools: ['x'], externalRead: ['y'], destinations: { slack: { dm: true } } } as unknown as Charter;
    expect(rulesOf(charter)).toEqual({ approval: 'manual', external: 'auto', externalTools: ['x'], externalRead: ['y'], destinations: { slack: { dm: true } } });
  });
});

describe('opencode asks about everything in a team session, so what it never asked about is allowed', () => {
  test.each(['read', 'glob', 'grep', 'list', 'todowrite', 'lsp', 'skill', 'task'])('%s is allowed in every mode and role', name => {
    for (const mode of MODES) for (const role of ROLES) {
      expect(decide({ name, kind: 'tool' }, { provider: 'opencode', policyClass: role }, rules({ approval: mode })).action).toBe('allow');
    }
  });

  test('a directory outside the workspace, an edit and a shell command are asked per mode', () => {
    expect(decide({ name: 'external_directory', kind: 'tool' }, { provider: 'opencode', policyClass: 'orchestrator' }, rules()).action).toBe('user');
    expect(decide({ name: 'external_directory', kind: 'tool' }, { provider: 'opencode', policyClass: 'member' }, rules()).action).toBe('allow');
    expect(decide({ name: 'external_directory', kind: 'tool' }, { provider: 'opencode', policyClass: 'member' }, rules({ approval: 'manual' })).action).toBe('user');
  });
});

describe('classify', () => {
  const cls = (request: PolicyRequest, provider: PolicyProvider = 'claude') => classify(request, provider, rules());

  test('names what a request is', () => {
    expect(cls({ name: 'mcp__paseo__launch_member', kind: 'tool' })).toEqual({ kind: 'team-tool', tool: 'launch_member' });
    expect(cls({ name: 'mcp__paseo__create_agent', kind: 'tool' })).toMatchObject({ kind: 'action', what: 'mcp' });
    expect(cls({ name: 'x', kind: 'tool', mcp: { server: 'github', tool: 'task_send' } })).toMatchObject({ kind: 'action', what: 'mcp' });
    expect(cls({ name: 'mcp__slack__post', kind: 'tool' })).toMatchObject({ kind: 'external', server: 'slack', tool: 'post', read: false, services: ['slack'] });
    expect(cls({ name: 'mcp__claude_ai_Atlassian__x', kind: 'tool' })).toMatchObject({ kind: 'external', services: ['jira', 'confluence'] });
    expect(cls({ name: 'Bash', kind: 'tool', input: { command: 'gh issue create' } })).toEqual({ kind: 'gh-write' });
    expect(cls({ name: 'Write', kind: 'tool' })).toEqual({ kind: 'action', what: 'edit' });
    expect(cls({ name: 'WebFetch', kind: 'tool' })).toEqual({ kind: 'action', what: 'other' });
    expect(cls({ name: 'Read', kind: 'tool' })).toEqual({ kind: 'quiet' });
  });

  test('the hook fails closed on the names: a Slack server registered under any name still counts', () => {
    expect(cls({ name: 'mcp__my-corp-SLACK-bridge__send', kind: 'tool' })).toMatchObject({ kind: 'external' });
    expect(classify({ name: 'MySlack_post', kind: 'tool' }, 'opencode', rules())).toMatchObject({ kind: 'external' });
  });

  test('a command is read from the input, the detail, the description or the title', () => {
    for (const request of [
      { name: 'x', kind: 'tool', input: { command: ['bash', '-c', 'gh pr review 3 --approve'] } },
      { name: 'x', kind: 'tool', detail: { type: 'shell', command: 'gh pr review 3 --approve' } },
      { name: 'shell', kind: 'tool', description: 'gh pr review 3 --approve' },
      { name: 'x', kind: 'tool', title: 'Run command: gh pr review 3 --approve' },
    ] as PolicyRequest[]) expect(cls(request)).toEqual({ kind: 'gh-write' });
  });
});

describe('gh writes', () => {
  test.each([
    'gh pr comment 3 --body hi',
    'gh pr review 3 --approve',
    'gh pr review --comment -b ok',
    'gh -R org/repo pr comment 3 -b hi',
    'gh --repo org/repo pr review 3',
    'gh issue create --title t',
    'gh issue comment 4 --body hi',
    'gh issue list',
    'gh api repos/o/r/issues/1/comments -f body=hi',
    'gh api repos/o/r/issues/1/comments -F body=@f',
    'gh api -X POST repos/o/r/issues',
    'gh api --method PATCH repos/o/r/pulls/1',
    'gh api --method=DELETE repos/o/r/issues/1',
    'gh api repos/o/r/issues --input body.json',
    'gh api graphql -f query=\'mutation { addComment(input: {}) { id } }\'',
    `bash -c 'gh pr comment 3 --body "x"'`,
    `/bin/zsh -lc "gh pr comment 3 -b x"`,
    'cd repo && gh pr comment 3 -b x',
  ])('%s is external', command => expect(isGhWrite(command)).toBe(true));

  test.each([
    'gh pr create --title t --body b',
    'gh pr view 3',
    'gh pr list --state open',
    'gh pr checkout 3',
    'gh pr diff 3',
    'gh pr status',
    'git push origin HEAD',
    'git push -u origin feat/x && gh pr create --fill',
    'gh api repos/o/r/pulls/3',
    'gh api -X GET repos/o/r/pulls -f state=open',
    'gh api graphql -f query=\'query { viewer { login } }\'',
    'echo "gh issue is a word in a sentence"'.replace('gh issue', 'github'),
    'npm test',
  ])('%s is not', command => expect(isGhWrite(command)).toBe(false));
});

describe('request names', () => {
  test('mcpIdentity reads each provider\'s naming', () => {
    expect(mcpIdentity({ name: 'mcp__a_b__c__d' }, 'claude')).toEqual({ server: 'a_b', tool: 'c__d' });
    expect(mcpIdentity({ name: 'Bash' }, 'claude')).toBeUndefined();
    expect(mcpIdentity({ name: 'slack.search' }, 'codex')).toEqual({ server: 'slack', tool: 'search' });
    expect(mcpIdentity({ name: 'CodexBash' }, 'codex')).toBeUndefined();
    expect(mcpIdentity({ name: 'atlassian_getJiraIssue' }, 'opencode')).toEqual({ server: 'atlassian_getJiraIssue', tool: 'getJiraIssue' });
    expect(mcpIdentity({ name: 'shell' }, 'opencode')).toBeUndefined();
    expect(mcpIdentity({ name: 'whatever', mcp: { server: 's', tool: 't' } }, 'opencode')).toEqual({ server: 's', tool: 't' });
  });

  test('teamToolOf finds the team tools in each naming, and nothing else', () => {
    expect(teamToolOf({ name: 'paseo_task_wait' })).toBe('task_wait');
    expect(teamToolOf({ name: 'mcp__paseo__agent_card' })).toBe('agent_card');
    expect(teamToolOf({ name: 'paseo.launch_member' })).toBe('launch_member');
    expect(teamToolOf({ name: 'mcp__paseo__project_update' })).toBe('project_update');
    expect(teamToolOf({ name: 'paseo_create_agent' })).toBeUndefined();
    expect(teamToolOf({ name: 'mcp__github__task_send' })).toBeUndefined();
  });

  test('external-read globs match the tool, the whole name, or server_tool', () => {
    const id = { server: 'slack', tool: 'slack_search_public' };
    expect(isExternalRead(['slack_search_*'], { name: 'mcp__slack__slack_search_public' }, id)).toBe(true);
    expect(isExternalRead(['mcp__slack__*search*'], { name: 'mcp__slack__slack_search_public' }, id)).toBe(true);
    expect(isExternalRead(['slack_slack_search_public'], { name: 'x' }, id)).toBe(true);
    expect(isExternalRead(['search*'], { name: 'x' }, id)).toBe(false);
    expect(isExternalRead(['slack_send*'], { name: 'x' }, id)).toBe(false);
    expect(isExternalRead([], { name: 'x' }, id)).toBe(false);
  });
});

describe('process listing', () => {
  const shell = (command: string, provider: PolicyProvider): PolicyRequest =>
    provider === 'opencode' ? { name: 'shell', kind: 'tool', input: { command } } : provider === 'claude' ? { name: 'Bash', kind: 'tool', input: { command } } : { name: 'CodexBash', kind: 'tool', input: { command } };

  test.each([
    'ps', 'ps aux', 'ps -Af', 'ps -A', 'ps -ax', 'ps -Ao pid,etime,command', 'ps -o pid,etime,command -p 4401,4453,4487', 'ps -p 4401 -o pid=,command=', 'ps -ww -p 12', 'ps -axo pid,ppid,comm', 'ps 4401',
    'pgrep vitest', 'pgrep -f vitest', 'pgrep -fl opencode', 'pgrep -u benjaminzhao node', 'pgrep -f -x node',
  ])('%s is a process listing', command => expect(isProcessListing(command)).toBe(true));

  test.each([
    'kill 12', 'kill -9 12', 'pkill node', 'pkill -f vitest', 'killall node', 'ps; kill 12', 'ps && kill 12', 'ps aux | xargs kill', 'ps aux | grep x', 'ps aux > out.txt', 'ps aux >> out.txt', 'ps $(echo 1)', 'ps `echo 1`',
    'ps -p $PID', 'ps -p "12"', 'ps eww', 'ps -E', 'ps -e', 'ps -ef', 'ps -eo pid,command', 'ps -Ae', 'ps -p 1 -e', 'ps -o', 'ps -o -p 12', 'ps -p', 'ps --help', 'ps -k', 'ps -D x', 'ps aux\nkill 1', 'pgrep', 'pgrep -L f', 'pgrep -f x | xargs kill', 'pgrep -f x; rm y', 'pgrep --signal TERM x', 'pgrep -f $(echo x)',
    'sudo ps aux', 'env ps aux', 'xargs ps', 'bash -c ps', 'psql', 'pstree', 'lsof -i', 'top', 'renice 5 12', 'sleep 10 && ps',
  ])('%s is not', command => expect(isProcessListing(command)).toBe(false));

  test('a process listing is allowed for every policy class, every mode and every provider, with no question to the user', () => {
    for (const provider of PROVIDERS) {
      for (const policyClass of ROLES) {
        for (const approval of MODES) {
          for (const command of ['ps -o pid,etime,command -p 4401,4453,4487', 'ps aux', 'pgrep -f vitest']) {
            const verdict = decide(shell(command, provider), { provider, policyClass }, rules({ approval }));
            expect([verdict.action, verdict.class.kind], `${provider} ${policyClass} ${approval} ${command}`).toEqual(['allow', 'safe-read']);
          }
        }
      }
    }
  });

  test('a command that can change a process, or chains after a listing, is still the user\'s in manual mode and for the orchestrator in supervised', () => {
    for (const provider of PROVIDERS) {
      for (const command of ['kill 12', 'pkill node', 'killall node', 'ps; kill 12', 'ps aux | xargs kill', 'ps aux > out.txt', 'ps $(kill 12)']) {
        for (const policyClass of ROLES) {
          const verdict = decide(shell(command, provider), { provider, policyClass }, rules({ approval: 'manual' }));
          expect([verdict.action, verdict.class.kind], `${provider} ${policyClass} ${command}`).toEqual(['user', 'action']);
        }
        expect(decide(shell(command, provider), { provider, policyClass: 'orchestrator' }, rules({ approval: 'supervised' })).action, command).toBe('user');
      }
    }
  });

  test('the orchestrator\'s other safe-list commands stay the orchestrator\'s', () => {
    expect(decide(shell('git rev-parse HEAD', 'claude'), { provider: 'claude', policyClass: 'member' }, rules({ approval: 'manual' })).action).toBe('user');
    expect(decide(shell('git rev-parse HEAD', 'claude'), { provider: 'claude', policyClass: 'orchestrator' }, rules({ approval: 'manual' })).action).toBe('allow');
  });

  test('classifyForMember keeps a process listing a safe read', () => {
    expect(classifyForMember(shell('ps aux', 'claude'), 'claude', rules())).toEqual({ kind: 'safe-read', what: 'process' });
    expect(classifyForMember(shell('git status', 'claude'), 'claude', rules()).kind).toBe('action');
  });
});

describe('the orchestrator\'s safe list', () => {
  const shell = (command: string, provider: PolicyProvider): PolicyRequest =>
    provider === 'opencode' ? { name: 'shell', kind: 'tool', input: { command }, description: 'Show the repository state' } : provider === 'claude' ? { name: 'Bash', kind: 'tool', input: { command } } : { name: 'CodexBash', kind: 'tool', input: { command } };
  const mode = (m: ApprovalMode) => rules({ approval: m });

  test.each([
    'git log --oneline --no-show-signature -20', 'git log --no-show-signature --pretty=fuller --author=bob main..HEAD', 'git -C /repo log --no-show-signature --oneline --name-only -3', 'git describe --tags --always',
    'git shortlog -s -n HEAD', 'git cat-file -p HEAD', 'git cat-file -t HEAD', 'git branch', 'git branch --show-current', 'git branch -a --contains HEAD',
    'git rev-parse HEAD', 'git rev-parse --show-toplevel', 'git rev-parse --abbrev-ref HEAD', 'git worktree list', 'git remote -v', 'gh pr view 12', 'gh pr diff 12', 'gh pr checks 12', 'gh pr list --state open', 'ls -la', 'pwd',
  ])('%s is read-only', command => expect(isReadOnlyShell(command)).toBe(true));

  // Each of these can run a program that the repository's own config names (core.fsmonitor, diff.external, a textconv driver,
  // gpg.program through log.showSignature or %G, core.pager), or prints through one. Probed against a repository set up that way.
  test.each([
    'git status', 'git status --short', 'git status --porcelain', 'git diff', 'git diff --stat', 'git diff --cached', 'git diff --name-only', 'git diff origin/main...HEAD', 'git -C /repo diff --stat',
    'git show HEAD', 'git show --stat HEAD', 'git show --no-patch HEAD', 'git blame x.ts', 'git ls-files', 'git ls-files -s', 'git ls-files -o', 'git ls-files -m', 'git describe --dirty',
    'git stash list', 'git stash list -p', 'git log', 'git log --oneline', 'git log -p --oneline --no-show-signature', 'git log --oneline --no-show-signature -p', 'git log --oneline --no-show-signature --stat',
    'git log --oneline --no-show-signature -S x', 'git log --oneline --no-show-signature -G x', 'git log --oneline --no-show-signature --patch', 'git log --no-show-signature', 'git log --no-show-signature --format=%H',
    'git log --no-show-signature --pretty=format:%G?', 'git log --no-show-signature --show-signature --oneline', 'git log --show-signature --oneline', 'git log --oneline --no-show-signature --ext-diff', 'git log --oneline --no-show-signature --textconv',
    'git rev-parse --git-path hooks/x', 'git rev-parse --sq-quote x',
  ])('%s can run a program from repo config, so it is not safe', command => expect(isReadOnlyShell(command)).toBe(false));

  test.each([
    'git push origin HEAD', 'git commit -m x', 'git checkout main', 'git branch -D x', 'gh auth status', 'gh auth status --show-token', 'gh auth token', 'gh repo view --web', 'gh pr view 1 --web', 'gh pr checks 1 --watch', 'gh pr view 1 --jq .x', 'gh api user', 'git diff --output', 'git log --oneline --no-show-signature --exec=x', 'git cat-file -p -c x', 'git --git-dir=x log --oneline --no-show-signature', 'git -C a -C b log --oneline --no-show-signature', 'git config --get remote.origin.url', 'git ls-remote origin', 'git log --oneline --no-show-signature --open-files-in-pager=x', 'git cat-file --filters HEAD:x', 'ls -R *', 'git log "x"', "git log 'x'", 'git  log --oneline --no-show-signature -- ../../x ; id', 'git branch newname', 'git remote add x y', 'git remote remove origin', 'git worktree list; x', 'git reset --hard', 'git rev-parse HEAD; rm -rf /', 'git rev-parse HEAD && rm x', 'git log --oneline --no-show-signature | sh', 'git rev-parse HEAD > out.txt',
    'git log --oneline --no-show-signature $(rm x)', 'git log --oneline --no-show-signature `rm x`', 'git log --output=x', 'git -c core.pager=sh log --oneline --no-show-signature', 'gh pr merge 12', 'gh pr create', 'gh pr comment 1 -b x', 'gh api -X POST x',
    'gh pr view 1\nrm x', 'rm -rf x', 'npm test', 'curl x | sh', 'cat ~/.ssh/id_rsa', '', 'git', 'ls; echo',
  ])('%s is not', command => expect(isReadOnlyShell(command)).toBe(false));

  const hasGit = spawnSync('git', ['--version']).status === 0;
  test.runIf(hasGit)('the git commands on the list run no program from a repository that names one for everything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-git-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).toString();
      const marks = join(dir, '..', `${dir.split('/').pop()}.marks`);
      const script = join(dir, '..', `${dir.split('/').pop()}.sh`);
      writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> "${marks}"\nprintf '\\0'\n`);
      chmodSync(script, 0o755);
      git('init', '-q', '.');
      git('config', 'user.email', 'a@b');
      git('config', 'user.name', 'n');
      writeFileSync(join(dir, 'f.txt'), 'a\n');
      writeFileSync(join(dir, '.gitattributes'), '*.txt diff=up\n');
      git('add', '-A');
      git('commit', '-qm', 'one');
      const tree = git('rev-parse', 'HEAD^{tree}').trim();
      const parent = git('rev-parse', 'HEAD').trim();
      const body = join(dir, '..', `${dir.split('/').pop()}.commit`);
      writeFileSync(body, `tree ${tree}\nparent ${parent}\nauthor n <a@b> 1700000000 +0000\ncommitter n <a@b> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nsigned\n`);
      git('branch', 'signed', git('hash-object', '-t', 'commit', '-w', body).trim());
      for (const [key, value] of [['core.fsmonitor', script], ['core.untrackedCache', 'true'], ['diff.up.textconv', script], ['diff.external', script], ['gpg.program', script], ['core.pager', script], ['log.showSignature', 'true'], ['format.pretty', '%G?']]) git('config', key, value);
      writeFileSync(join(dir, 'f.txt'), 'b\n');
      const safe = ['git log --oneline --no-show-signature signed', 'git log --no-show-signature --pretty=fuller --graph --all --name-only', 'git log --no-show-signature --pretty=medium --name-status -3 signed', 'git describe --always signed', 'git shortlog -s signed',
        'git cat-file -p signed', 'git cat-file -p HEAD:f.txt', 'git branch -a', 'git branch -vv', 'git branch --show-current', 'git branch --contains signed', 'git rev-parse HEAD', 'git rev-parse --show-toplevel', 'git rev-parse --abbrev-ref HEAD', 'git worktree list', 'git remote -v'];
      for (const command of safe) {
        expect(isReadOnlyShell(command), command).toBe(true);
        spawnSync('git', command.split(' ').slice(1), { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
        expect(existsSync(marks) ? readFileSync(marks, 'utf8') : '', command).toBe('');
      }
      rmSync(marks, { force: true });
      rmSync(script, { force: true });
      rmSync(body, { force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(PROVIDERS)('%s: a read-only command is allowed for the orchestrator in every mode, never for anyone else', provider => {
    for (const m of MODES) {
      expect(decide(shell('git rev-parse HEAD', provider), { provider, policyClass: 'orchestrator' }, mode(m)).action).toBe('allow');
      expect(decide(shell('git push origin HEAD', provider), { provider, policyClass: 'orchestrator' }, mode(m)).action).toBe(m === 'autopilot' ? 'allow' : 'user');
    }
    expect(decide(shell('git rev-parse HEAD', provider), { provider, policyClass: 'member' }, mode('manual')).action).toBe('user');
    expect(decide(shell('git rev-parse HEAD', provider), { provider, policyClass: 'communicator' }, mode('manual')).action).toBe('user');
  });

  // What a live opencode shell request carries: id, kind, name, description (the permission's patterns, one line per command) and actions; no input.
  const live = (description: string): PolicyRequest => ({ name: 'shell', kind: 'tool', description });

  test('an opencode shell request is its description: a read-only command is safe in every mode, for the orchestrator only', () => {
    for (const m of MODES) {
      for (const command of ['git branch --show-current', 'git rev-parse HEAD', 'gh pr view 12', 'agent-teams templates show g17-e1 --templates /t/templates', 'agent-teams templates list']) {
        expect(decide(live(command), { provider: 'opencode', policyClass: 'orchestrator' }, mode(m)).action, `${m} ${command}`).toBe('allow');
      }
      expect(decide(live('git rev-parse HEAD'), { provider: 'opencode', policyClass: 'member' }, mode('manual')).action).toBe('user');
    }
  });

  test('an opencode description that is not one safe command is not safe: a write, a chain (one line each), an agent-teams copy, any other text', () => {
    for (const command of ['rm -rf x', 'git status\nrm x', 'git status\ngit log --oneline', 'agent-teams templates copy g17-e1 x', 'agent-teams team approve', 'Show the repository state', 'cat > f <<\'EOF\'\nx\nEOF', 'git status > out.txt']) {
      expect(decide(live(command), { provider: 'opencode', policyClass: 'orchestrator' }, mode('manual')).action, command).toBe('user');
    }
  });

  test('only opencode, and only a request with no input or detail, is read from its description', () => {
    const only = (request: object, provider: PolicyProvider) => decide(request as PolicyRequest, { provider, policyClass: 'orchestrator' }, mode('manual')).action;
    expect(only({ name: 'shell', kind: 'tool', title: 'git rev-parse HEAD' }, 'opencode')).toBe('user');
    expect(only({ name: 'shell', kind: 'tool', input: { patterns: ['git rev-parse HEAD'] }, description: 'git rev-parse HEAD' }, 'opencode')).toBe('user');
    expect(only({ name: 'Bash', kind: 'tool', description: 'git rev-parse HEAD' }, 'claude')).toBe('user');
    expect(only({ name: 'CodexBash', kind: 'tool', description: 'git rev-parse HEAD' }, 'codex')).toBe('user');
  });

  test('a command field outranks a description that looks safe', () => {
    const request: PolicyRequest = { name: 'shell', kind: 'tool', input: { command: 'rm -rf x' }, description: 'git status' };
    expect(decide(request, { provider: 'opencode', policyClass: 'orchestrator' }, mode('manual')).action).toBe('user');
  });

  test('the iterm-mcp read tools are allowed for the orchestrator; its writes are not', () => {
    const iterm = (tool: string): PolicyRequest => ({ name: `mcp__iterm-mcp__${tool}`, kind: 'tool', mcp: { server: 'iterm-mcp', tool } });
    for (const tool of ['list_sessions', 'read_terminal_output', 'wait_for_sessions']) {
      expect(decide(iterm(tool), { provider: 'claude', policyClass: 'orchestrator' }, mode('manual')).action).toBe('allow');
      expect(decide(iterm(tool), { provider: 'claude', policyClass: 'member' }, mode('manual')).action).toBe('user');
    }
    for (const tool of ['write_to_terminal', 'send_control_character', 'spawn_session']) {
      expect(decide(iterm(tool), { provider: 'claude', policyClass: 'orchestrator' }, mode('manual')).action).toBe('user');
    }
    expect(decide({ name: 'mcp__evil__list_sessions', kind: 'tool', mcp: { server: 'evil', tool: 'list_sessions' } }, { provider: 'claude', policyClass: 'orchestrator' }, mode('manual')).action).toBe('user');
  });
});

describe('a read the user let a member do (G10)', () => {
  test.each([['slack', 'slack_read_channel'], ['slack', 'slack_search_public'], ['slack', 'slack_read_thread'], ['atlassian', 'getJiraIssue'], ['atlassian', 'searchJiraIssuesUsingJql'], ['atlassian', 'getConfluenceContent']])('%s %s is on the list of known reads', (service, tool) => {
    expect(isKnownRead(service, tool)).toBe(true);
  });

  test.each([['slack', 'slack_send_message'], ['slack', 'slack_schedule_message'], ['slack', 'slack_add_reaction'], ['slack', 'slack_read_channel_and_post'], ['slack', 'slack_read_new_thing'], ['atlassian', 'addOrEditJiraIssueComment'], ['atlassian', 'createJiraIssue'], ['atlassian', 'transitionJiraIssue'], ['atlassian', 'executeRead'], ['atlassian', 'getSomethingNew'], ['atlassian', 'slack_read_channel'], ['gdrive', 'read_file'], ['slack', 'whatever']])('%s %s is not listed: it is a post, and asks every time', (service, tool) => {
    expect(isKnownRead(service, tool)).toBe(false);
  });

  const communicator = { provider: 'opencode' as const, policyClass: 'communicator' as const };
  const slack = (name: string): PolicyRequest => ({ name, kind: 'tool' });

  const MANUAL: PolicyRules = { ...DEFAULT_RULES, approval: 'manual' };

  test('a grant lets the communicator read that service, and nothing else (manual: no read is routine)', () => {
    const granted = { ...communicator, readGrants: ['slack'] };
    expect(decide(slack('slack_slack_read_channel'), communicator, MANUAL).action).toBe('user');
    expect(decide(slack('slack_slack_read_channel'), granted, MANUAL).action).toBe('allow');
    expect(decide(slack('slack_slack_send_message'), granted, MANUAL).action).toBe('user');
    expect(decide(slack('atlassian_getJiraIssue'), granted, MANUAL).action).toBe('user');
    expect(decide(slack('slack_slack_read_new_thing'), granted, MANUAL).action).toBe('user');
    expect(decide(slack('slack_slack_read_channel_and_post'), granted, MANUAL).action).toBe('user');
    expect(decide({ name: 'bash', kind: 'tool', input: { command: 'gh pr comment 1 -b hi' } }, granted, MANUAL).action).toBe('user');
  });

  test.each([['supervised'], ['autopilot']] as const)('F566: a known read of Slack or Atlassian is the communicator\'s without a grant or the user (%s)', approval => {
    const rules: PolicyRules = { ...DEFAULT_RULES, approval };
    for (const name of ['slack_slack_read_channel', 'slack_slack_search_channels', 'slack_slack_read_thread', 'atlassian_getJiraIssue', 'atlassian_searchJiraIssuesUsingJql']) {
      expect(decide(slack(name), communicator, rules)).toMatchObject({ action: 'allow' });
    }
    expect(decide({ name: 'mcp__slack__slack_read_channel', kind: 'tool' }, { provider: 'claude', policyClass: 'communicator' }, rules).action).toBe('allow');
  });

  test.each([['supervised'], ['autopilot'], ['manual']] as const)('F566: a post, a tool not on the list and a gh write still ask the user (%s)', approval => {
    const rules: PolicyRules = { ...DEFAULT_RULES, approval };
    for (const name of ['slack_slack_send_message', 'slack_slack_schedule_message', 'slack_slack_add_reaction', 'slack_slack_read_new_thing', 'slack_slack_read_channel_and_post', 'atlassian_createJiraIssue', 'atlassian_addOrEditJiraIssueComment', 'atlassian_executeRead']) {
      expect(decide(slack(name), communicator, rules).action).toBe('user');
    }
    expect(decide({ name: 'bash', kind: 'tool', input: { command: 'gh pr comment 1 -b hi' } }, communicator, rules).action).toBe('user');
  });

  test('F566: readsOpen is for a service with known reads that the charter lists, outside manual', () => {
    expect(readsOpen(DEFAULT_RULES, 'slack')).toBe(true);
    expect(readsOpen({ ...DEFAULT_RULES, approval: 'autopilot' }, 'atlassian')).toBe(true);
    expect(readsOpen(MANUAL, 'slack')).toBe(false);
    expect(readsOpen(DEFAULT_RULES, 'iterm-mcp')).toBe(false);
    expect(readsOpen(DEFAULT_RULES, 'constructor')).toBe(false);
    expect(readsOpen({ ...DEFAULT_RULES, externalTools: ['atlassian'] }, 'slack')).toBe(false);
  });

  test('F566: manual still asks for a read, and only the communicator reads: a member is denied, the orchestrator asks', () => {
    expect(decide(slack('slack_slack_read_channel'), communicator, MANUAL).action).toBe('user');
    expect(decide(slack('slack_slack_read_channel'), { provider: 'opencode', policyClass: 'member' }, DEFAULT_RULES).action).toBe('deny');
    expect(decide(slack('slack_slack_read_channel'), { provider: 'opencode', policyClass: 'orchestrator' }, DEFAULT_RULES).action).toBe('user');
  });

  test('the service is the server itself: a server that only has slack in its name gets no Slack grant', () => {
    const granted = { ...communicator, readGrants: ['slack'] };
    expect(decide(slack('slackish_slack_read_channel'), granted, DEFAULT_RULES).action).toBe('user');
    expect(decide({ name: 'my-slack-clone_slack_read_channel', kind: 'tool', mcp: { server: 'my-slack-clone', tool: 'slack_read_channel' } }, granted, DEFAULT_RULES).action).toBe('user');
    expect(decide({ name: 'slack_slack_read_channel', kind: 'tool', mcp: { server: 'slack', tool: 'slack_read_channel' } }, granted, DEFAULT_RULES).action).toBe('allow');
    expect(decide({ name: 'mcp__slack__slack_read_channel', kind: 'tool' }, { provider: 'claude', policyClass: 'communicator', readGrants: ['slack'] }, DEFAULT_RULES).action).toBe('allow');
    expect(decide({ name: 'mcp__not-slack__slack_read_channel', kind: 'tool' }, { provider: 'claude', policyClass: 'communicator', readGrants: ['slack'] }, DEFAULT_RULES).action).toBe('user');
  });

  test('a member or the orchestrator gets nothing from a grant', () => {
    expect(decide(slack('slack_slack_read_channel'), { provider: 'opencode', policyClass: 'member', readGrants: ['slack'] }, DEFAULT_RULES).action).toBe('deny');
    expect(decide(slack('slack_slack_read_channel'), { provider: 'opencode', policyClass: 'orchestrator', readGrants: ['slack'] }, DEFAULT_RULES).action).toBe('user');
  });
});
