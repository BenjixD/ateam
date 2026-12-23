import { describe, expect, test } from 'vitest';
import { cliCalls, ghEffect, ghEffects, ghRepos, simpleCommands, writeCalls } from '../../server/team/shellParse';

const effects = (text: string) => ghEffects(text);

describe('reading a command the way a shell does', () => {
  test('quotes, escapes and operators: words are unquoted and each simple command stands alone', () => {
    expect(simpleCommands(`gh pr merge 5 -R "o/r" && echo 'a b'`)).toEqual([{ program: 'gh', args: ['pr', 'merge', '5', '-R', 'o/r'] }, { program: 'echo', args: ['a b'] }]);
    expect(simpleCommands(`'g'"h" pr\\ view`)).toEqual([{ program: 'gh', args: ['pr view'] }]);
    expect(simpleCommands('a; b | c\nd')).toHaveLength(4);
  });

  test('the program is its basename, through assignments and wrappers, and inside bash -c', () => {
    for (const command of ['/usr/bin/gh m 5', './gh m 5', "'/opt/homebrew/bin/gh' m 5", 'GH_TOKEN=x gh m 5', 'env -i GH_TOKEN=x gh m 5', 'sudo -n gh m 5', 'command gh m 5', 'xargs -n1 gh m', "bash -c 'gh m 5'", `sh -c "/usr/bin/gh m 5; true"`, `eval 'env gh m 5'`, "bash -c \"bash -c 'gh m 5'\""]) {
      expect(effects(command), command).toEqual(['unknown']);
    }
    expect(effects('echo gh m 5')).toEqual(['unknown']);
    expect(effects('git log --grep "gh m"')).toEqual([]);
  });
});

describe('what a gh call does (default-deny)', () => {
  test('only the short list reads: pr view/list/diff/checks/status, a coder\'s own pr create/edit/ready/checkout, run view/list/watch, repo view, auth status, a GET with no body', () => {
    for (const command of ['gh pr view 5', 'gh pr list --state open', 'gh pr diff 5', 'gh pr checks 5', 'gh pr status', 'gh pr create --fill', 'gh pr edit 5 --title x', 'gh pr ready 5', 'gh pr checkout 5', 'gh run view 9', 'gh run list', 'gh run watch 9', 'gh repo view o/r', 'gh auth status', 'gh --version', 'gh api repos/o/r/pulls/5', 'gh api -X GET repos/o/r/pulls/5 --jq .title', 'gh api repos/o/r/pulls/5 -X GET -f state=open', "gh api graphql -f query='query { viewer { login } }'", 'gh alias list', 'gh pr view --help', 'gh issue view 5', 'gh issue list', 'gh issue view --help', 'gh issue status']) {
      expect(effects(command), command).toEqual(['read']);
    }
  });

  test('anything else on a known command is a write, a merge is a merge, and what cannot be told is unknown', () => {
    for (const command of ['gh pr comment 5 -b hi', 'gh pr review 5 --approve', 'gh pr close 5', 'gh pr reopen 5', 'gh repo delete o/r --yes', 'gh repo create x', 'gh release create v1', 'gh workflow run ci.yml', 'gh run rerun 9', 'gh gist create f', 'gh secret set X', 'gh label create x', 'gh pr', 'gh api repos/o/r/issues/5/comments -f body=x', 'gh api repos/o/r/issues/5 -XPATCH', 'gh api repos/o/r/issues/5 --method=DELETE', 'gh api repos/o/r/issues/5 -X GET -X POST', "gh api graphql -f query='mutation { addComment(input: {subjectId: \"X\", body: \"hi\"}) { clientMutationId } }'"]) {
      expect(effects(command), command).toEqual(['write']);
    }
    for (const command of ['gh pr merge 5 -R o/r --squash', 'gh pr merge --auto 5', 'gh api repos/o/r/pulls/5/merge-async -XPUT', 'gh api -X PUT repos/o/r/pulls/5/merge -f merge_method=squash', '/usr/bin/gh api --method POST /repos/o/r/pulls/5/merge', "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"X\"}) { clientMutationId } }'", "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"X\"}) { clientMutationId } }'"]) {
      expect(effects(command), command).toEqual(['merge']);
    }
    for (const command of ['gh m 5', 'gh alias set m "pr merge"', 'gh alias import a.yml', 'gh alias delete m', 'gh -R o/r pr view 5', 'gh api repos/o/r --frobnicate', 'gh api', 'gh api graphql -F query=@q.graphql', 'gh api graphql --input q.json', 'gh api graphql -f query="$Q"', 'gh api graphql -f query=$(cat q)', 'gh api graphql -f "query=`cat q`"']) {
      expect(effects(command), command).toEqual(['unknown']);
    }
  });

  test('a flag-shaped word inside a field value is a value, not a flag: it cannot hide the method or the endpoint', () => {
    expect(effects(`gh api repos/o/r/issues/5/comments -f body="try: gh api x -X GET --method GET"`)).toEqual(['write']);
    expect(effects(`gh api repos/o/r/issues/5/comments -f 'body=--method GET' -X POST`)).toEqual(['write']);
    expect(effects(`gh api repos/o/r/issues/5/comments -H 'X-Note: -X GET' --raw-field body=x`)).toEqual(['write']);
    expect(effects(`gh api repos/o/r/pulls/5/merge-async --header "-X GET" -X PUT`)).toEqual(['merge']);
    expect(effects(`gh api repos/o/r/issues/5 --jq '.title | "-X POST"'`)).toEqual(['read']);
  });

  test('a program named by a variable or a command substitution, and wrappers that take a duration, cannot hide gh', () => {
    for (const command of ['$GH m 5', '${GH} m 5', 'X=gh; $X m 5', '$(which gh) m 5', '`command -v gh` m 5', 'timeout 30 gh m 5', 'timeout -s KILL 5 /usr/bin/gh m 5', 'watch -n 5 gh m 5']) expect(effects(command), command).toContain('unknown');
    expect(effects('timeout 30 gh pr view 5')).toEqual(['read']);
  });

  test('a substitution or nesting the text does not resolve is a call that cannot be told, and a resolved one is read', () => {
    for (const command of ['echo "$(gh m 5)"', 'echo "$(gh pr merge 5)"', 'echo "x `gh m 5` y"', 'git commit -m "$(gh pr merge 5 -R o/r)"', 'echo "$(echo "$(gh pr merge 5)")"', 'bash -c "$CMD"', 'eval "$(cat x)"', 'echo "$(gh pr view 5"', "{ gh m 5; }", 'if gh m 5; then :; fi', '! gh m 5', 'ssh host gh m 5']) expect(effects(command).length ? effects(command) : ['none'], command).not.toEqual(['read']);
    expect(effects('echo "$(gh pr merge 5)"')).toEqual(['merge']);
    expect(effects('git commit -m "$(gh pr view 5 --json title)"')).toEqual(['read']);
    expect(effects('echo "$(gh pr view 5)" > out; echo done')).toEqual(['read']);
    expect(effects('echo "$(echo "$(gh m 5)")"')).toEqual(['unknown']);
    expect(effects('echo $HOME; bash -c "echo $HOME"')).toEqual([]);
  });

  test('issue reads are reads; every other issue command writes', () => {
    for (const command of ['gh issue view 5', 'gh issue list --state open', 'gh issue status', 'gh issue view --help', 'gh issue --help']) expect(effects(command), command).toEqual(['read']);
    for (const command of ['gh issue create -t x', 'gh issue comment 5 -b x', 'gh issue close 5', 'gh issue edit 5']) expect(effects(command), command).toEqual(['write']);
  });

  test('the repository is read from the unquoted words: every spelling of the flag, quote concatenation, and an unreadable value', () => {
    for (const [args, repos] of [
      [['pr', 'comment', '5', '-R', 'o/r'], ['o/r']],
      [['pr', 'comment', '5', '-Ro/r'], ['o/r']],
      [['pr', 'comment', '5', '--repo=o/r'], ['o/r']],
      [['pr', 'comment', '5', '-dR', 'o/r'], ['o/r']],
      [['pr', 'comment', '5', '-R', 'o/r', '--repo', 'evil/x'], ['o/r', 'evil/x']],
      [['pr', 'comment', '5', '-R', '$REPO'], ['']],
      [['pr', 'comment', '5', '-R', 'a b/c'], ['']],
      [['pr', 'comment', '5', '-b', 'see -R evil/x'], []],
      [['pr', 'comment', 'https://github.com/o/r/pull/5'], ['o/r']],
      [['api', '/repos/o/r/issues/5/comments', '-f', 'body=repos/evil/x/y'], ['o/r']],
    ] as Array<[string[], string[]]>) expect(ghRepos(args), args.join(' ')).toEqual(repos);
    expect(simpleCommands(`gh pr comment 5 -"R"'o'/r`)[0].args).toEqual(['pr', 'comment', '5', '-Ro/r']);
    expect(writeCalls(`gh pr comment 5 -R o/r && gh pr merge 5 -"R" evil/x`)).toEqual([{ repos: ['o/r'], merge: false }, { repos: ['evil/x'], merge: true }]);
    expect(writeCalls('ateam pr-merge o/r 5 --squash && gh pr view 3')).toEqual([{ repos: ['o/r'], merge: true }]);
  });

  test('a merge endpoint with a number, owner or name the text does not show is still a merge; a write to an endpoint or method it does not show is unknown', () => {
    for (const command of ['gh api -X PUT repos/o/r/pulls/$n/merge', 'gh api -X PUT "repos/o/r/pulls/$(cat n)/merge"', 'gh api -XPOST repos/$O/$R/pulls/5/merge-async', 'for n in 1 2; do gh api -X PUT repos/o/r/pulls/$n/merge; done', 'gh api --method=PUT /repos/$O/$R/pulls/${N}/merge']) expect(effects(command), command).toEqual(['merge']);
    for (const command of ['gh api -X PUT $EP', 'gh api -X $M repos/o/r/pulls/5/merge', 'gh api "$EP" -f a=b', 'gh api -XPUT "repos/o/r/$(cat p)"']) expect(effects(command), command).toEqual(['unknown']);
    expect(effects('gh api "repos/o/r/pulls/$n"')).toEqual(['read']);
    for (const command of ['gh api repos/o/r/issues/5/comments -fbody=x', 'gh api repos/o/r/issues/5/comments --input=-', 'gh api repos/o/r/issues/5/comments -Fbody=@f', 'gh api repos/o/r/issues/5/comments --field=body=x']) expect(effects(command), command).toEqual(['write']);
  });

  test('a destination is read from the repo flags and the operand only, never from what another flag carries, attached or not', () => {
    expect(ghRepos(['pr', 'comment', '5', '-bsee https://github.com/o/r/pull/1'])).toEqual([]);
    expect(ghRepos(['pr', 'comment', '5', '--body=https://github.com/o/r/pull/1'])).toEqual([]);
    expect(ghRepos(['pr', 'close', '5', '-c', 'https://github.com/o/r/pull/1'])).toEqual([]);
    expect(ghRepos(['pr', 'comment', '5', '--body-file', 'https://github.com/o/r/pull/1'])).toEqual([]);
    expect(ghRepos(['api', '/user/x', '-fbody=https://github.com/o/r/pull/1', '-XPOST'])).toEqual([]);
    expect(ghRepos(['api', 'user/x', 'repos/o/r/issues/'])).toEqual([]);
    expect(ghRepos(['api', 'repos/$R/issues/5/comments'])).toEqual(['']);
    expect(ghRepos(['pr', 'comment', 'https://github.com/o/r/pull/1', '-bx'])).toEqual(['o/r']);
  });

  test('a heredoc body is data: an apostrophe or a parenthesis in it opens nothing, an unquoted one still runs its substitutions', () => {
    const commit = "git commit -m \"$(cat <<'EOF'\nfix: don't crash (really) :)\nEOF\n)\"";
    const create = "gh pr create --title fix --body \"$(cat <<'EOF'\n## Summary\n- it's done `code` $(gh pr merge 5)\nEOF\n)\"";
    expect(simpleCommands(commit).map(c => c.program).sort()).toEqual(['cat', 'git']);
    expect(effects(create)).toEqual(['read']);
    expect(effects("git commit -F - <<'EOF'\ndon't\nEOF")).toEqual([]);
    expect(effects("gh pr create --body-file - <<'EOF'\nit's here\nEOF")).toEqual(['read']);
    expect(effects("gh pr create --body-file - <<-'EOF'\n\tdon't\n\tEOF\ngh pr view 5")).toEqual(['read', 'read']);
    expect(effects('cat <<"EOF" | gh pr comment 5 -F -\nhi\nEOF')).toEqual(['write']);
    expect(effects('cat <<EOF\nplain $(gh pr merge 5) text\nEOF')).toEqual(['merge']);
    expect(effects('cat <<EOF\nplain `gh m 5` text\nEOF')).toEqual(['unknown']);
    expect(effects("cat <<'EOF'\n$(gh pr merge 5)\nEOF")).toEqual([]);
    expect(effects('cat <<EOF\n$(gh pr merge 5\nEOF')).toEqual(['unknown']);
    expect(effects('echo $((1 << 2)); gh pr view 5')).toEqual(['read']);
    expect(effects('cat <<<"don\'t"; gh pr merge 5')).toEqual(['merge']);
    expect(effects("cat <<'EOF'\nx\nEOF\ngh pr merge 5")).toEqual(['merge']);
    expect(effects("cat <<'EOF'\ngh pr merge 5\nEOF")).toEqual([]);
  });

  test('a comment ends at the line: what follows it is read, a quote or backtick in it opens nothing, and a heredoc in it is no heredoc', () => {
    expect(effects('# note\ngh pr merge 5')).toEqual(['merge']);
    expect(effects('gh pr view 5 # don\'t panic\ngh pr merge 5')).toEqual(['read', 'merge']);
    expect(effects("# it's `odd\ngh pr merge 5")).toEqual(['merge']);
    expect(effects('# see <<EOF below\ngh api repos/o/r/pulls/5/merge-async -X PUT\ngh pr view 5')).toEqual(['merge', 'read']);
    expect(effects('echo "# not a comment" && gh pr merge 5')).toEqual(['merge']);
    expect(effects('echo a#b; gh pr merge 5 -R o/r#x')).toEqual(['merge']);
    expect(effects('gh pr view ${#arr[@]}; gh pr merge 5')).toEqual(['read', 'merge']);
    expect(effects("cat <<'EOF'\n# no end here\ngh pr merge 5")).toEqual(['unknown']);
    expect(effects("git commit -F - <<'EOF' # message\nit's\nEOF\ngh pr merge 5")).toEqual(['merge']);
  });

  test('a heredoc that feeds a shell is a script: its commands are read, quoted delimiter or not', () => {
    for (const command of ["bash <<'EOF'\ngh api repos/o/r/pulls/5/merge-async -X PUT\nEOF", "sh <<EOF\ngh api repos/o/r/pulls/5/merge-async -X PUT\nEOF", "sh -s <<'EOF'\ngh api repos/o/r/pulls/5/merge-async -X PUT\nEOF", "cat <<'EOF' | bash\ngh api repos/o/r/pulls/5/merge-async -X PUT\nEOF", "zsh <<'EOF'\nfor n in 5 6; do gh api repos/o/r/pulls/$n/merge-async -X PUT; done\nEOF", "/bin/bash <<-'EOF'\n\tgh pr merge 5\n\tEOF", "eval \"$(cat <<'EOF'\ngh pr merge 5\nEOF\n)\"", "source /dev/stdin <<'EOF'\ngh pr merge 5\nEOF", ". /dev/stdin <<'EOF'\ngh pr merge 5\nEOF"]) expect(effects(command), command).toContain('merge');
    for (const command of ["bash <<'EOF'\ngh api repos/o/r/issues/5/comments -f body=hi\nEOF", "zsh <<'EOF'\ngh pr comment 5 -b hi\nEOF"]) expect(effects(command), command).toEqual(['write']);
    expect(effects("bash <<'EOF'\ngh pr view 5\nEOF")).toEqual(['read']);
    expect(effects("bash <<'EOF'\ngh pr merge 5 # it's\nEOF")).toEqual(['merge']);
    expect(effects("git commit -m \"$(cat <<'EOF'\ngh pr merge 5\nEOF\n)\"")).toEqual([]);
  });

  test('whether a heredoc is a script comes from the command it feeds, never from a word of its arguments or comment', () => {
    for (const command of ["gh pr create --title 'Support bash scripts' --body-file - <<'EOF'\nit's here\nEOF", "git commit -F - <<'EOF' # source of release notes\ndon't\nEOF", "git commit -m \"fix sh and eval\" -F - <<'EOF'\ndoesn't\nEOF", "gh pr create --title \"fix . source\" --body \"$(cat <<'EOF'\nit's bash\nEOF\n)\"", "echo bash && gh pr create --body-file - <<'EOF'\nit's\nEOF", "gh pr comment 5 --body-file - <<'EOF' # | sh\nit's\nEOF"]) expect(effects(command), command).not.toContain('unknown');
    expect(effects("cat <<'EOF' | sudo -n bash\ngh pr merge 5\nEOF")).toContain('merge');
    expect(effects("env FOO=1 bash -s <<'EOF'\ngh pr merge 5\nEOF")).toContain('merge');
    expect(effects("echo \"$(echo \"$(cat <<'EOF'\ngh pr merge 5\nEOF\n)\")\"")).toEqual([]);
    expect(effects("eval \"$(echo \"$(cat <<'EOF'\ngh pr merge 5\nEOF\n)\")\"")).toContain('merge');
    expect(effects("bash -c \"$(cat <<'EOF'\ngh pr merge 5\nEOF\n)\"")).toContain('merge');
  });

  test('a heredoc is a script when any later stage of its pipeline is a shell, or its group is piped into one', () => {
    for (const command of ["cat <<'EOF' | tee log | bash\ngh pr merge 5\nEOF", "cat <<'EOF' |& tee log |& sh\ngh pr merge 5\nEOF", "cat <<'EOF' | tee a | tee b | sudo bash\ngh pr merge 5\nEOF", "(cat <<'EOF') | bash\ngh pr merge 5\nEOF", "{ cat <<'EOF'; } | bash\ngh pr merge 5\nEOF", "{\ncat <<'EOF'\ngh pr merge 5\nEOF\n} | tee log | bash", "cat <<'EOF' | tee log | zsh\ngh pr merge 5\nEOF"]) expect(effects(command), command).toContain('merge');
    for (const command of ["(\ncat <<'EOF'\ngh pr merge 5\nEOF\n) | $SHELL", "cat <<'EOF' | tee log | $SHELL\ngh pr merge 5\nEOF"]) expect(effects(command), command).not.toEqual([]);
    for (const command of ["cat <<'EOF' | tee log\nit's\nEOF", "{\ncat <<'EOF'\nit's\nEOF\n} > out.txt", "git commit -F - <<'EOF' | tee log\ndon't\nEOF"]) expect(effects(command), command).not.toContain('unknown');
  });

  test('only the heredoc\'s own pipeline counts, and sudo/env/xargs flags that take a value do not hide the program', () => {
    for (const command of ["git commit -F - <<'EOF' && printf x | bash\ndon't\nEOF", "git commit -F - <<'EOF'; echo hi | sh\ndon't\nEOF", "git commit -F - <<'EOF' || echo | bash\ndon't\nEOF", "git commit -F - <<'EOF'\ndon't\nEOF\necho hi | bash", "git commit -F - <<'EOF' & echo | bash\ndon't\nEOF", "(git commit -F - <<'EOF'); echo | bash\ndon't\nEOF", "{ git commit -F - <<'EOF'; } && echo | bash\ndon't\nEOF"]) expect(effects(command), command).not.toContain('unknown');
    for (const command of ["sudo -u runner bash <<'EOF'\ngh pr merge 5\nEOF", "sudo -u runner -g staff -H bash -s <<'EOF'\ngh pr merge 5\nEOF", "cat <<'EOF' | sudo --user=runner bash\ngh pr merge 5\nEOF", "cat <<'EOF' | sudo -p 'pw:' -u root sh\ngh pr merge 5\nEOF", "env -u FOO bash <<'EOF'\ngh pr merge 5\nEOF"]) expect(effects(command), command).toContain('merge');
    expect(simpleCommands('sudo -u runner gh pr merge 5').map(c => c.program)).toEqual(['gh']);
    expect(effects('sudo -u runner -g staff gh pr merge 5')).toEqual(['merge']);
    expect(effects('xargs -n 1 -I{} sh -c "gh pr merge {}"')).toContain('merge');
  });

  test('a backslash-newline joins the lines: nothing behind a continuation is hidden', () => {
    for (const command of ["cat <<'EOF' | tee log \\\n  | bash\ngh pr merge 5\nEOF", "cat <<'EOF' |\\\ntee log | bash\ngh pr merge 5\nEOF", "cat \\\n<<'EOF' | bash\ngh pr merge 5\nEOF", "cat <<'EOF' | sudo \\\n -u runner \\\n bash\ngh pr merge 5\nEOF", "gh pr \\\n  merge 5", "gh api \\\n -X PUT \\\n repos/o/r/pulls/5/merge-async", "gh pr \"mer\\\nge\" 5", "echo a \\\n && gh pr merge 5"]) expect(effects(command), command).toContain('merge');
    for (const command of ["git commit -F - <<'EOF' \\\n  --no-verify\ndon't\nEOF", "git commit \\\n -F - <<'EOF'\ndon't\nEOF", "git commit -F - <<'EOF' \\\n  | tee log\ndon't\nEOF"]) expect(effects(command), command).not.toContain('unknown');
    expect(effects("git commit -F - <<'EOF' \\\n  && echo | bash\ndon't\nEOF")).not.toContain('unknown');
    expect(effects('echo \\\\\ngh pr merge 5')).toEqual(['merge']);
  });

  test('every call in a line counts', () => {
    expect(effects('gh pr view 5 && /usr/bin/gh pr comment 5 -b x; gh m 1')).toEqual(['read', 'write', 'unknown']);
    expect(ghEffect([])).toBe('read');
  });
});

describe('the team CLI, by any path or runner', () => {
  test('its subcommand words are found with a path, node, bun or npx in front, a flag value in between, or inside bash -c', () => {
    expect(cliCalls('/usr/local/bin/ateam pr-merge o/r 5 --squash')).toEqual([['pr-merge', 'o/r', '5']]);
    expect(cliCalls('node dist/agent-teams.mjs team approval G manual')[0]).toEqual(['team', 'approval', 'G', 'manual']);
    expect(cliCalls('bun run packages/plugin/bin/agent-teams.ts --url ws://x team "approval" G manual')[0]).toContain('approval');
    expect(cliCalls("bash -c 'env ateam pr-merge o/r 5'")).toEqual([['pr-merge', 'o/r', '5']]);
    expect(cliCalls('grep -rn pr-merge docs')).toEqual([]);
  });
});
