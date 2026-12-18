---
format: 1
name: pr-review-team
description: An always-on PR-review watcher: reviewers that read the pull requests you review and report issues with stable codes; read-only
approval: orchestrator-only
retire: keep
external: ask
external-tools: github
---
Rules: read-only review. No code is changed and no branch is made. A reviewer reads the PR and reviews the code; it runs no test suites, builds
or package installs on it (CI does that). A reviewer never comments on a GitHub PR on its own: a PR comment is
posted only after the orchestrator says so, and the orchestrator asks the user first. Every concern goes to the orchestrator for the user.
Every issue gets a stable code `<repo>#<pr>-<R|S|G><n>` (for example `platform#123-S2`) so the user can refer to it; the codes stay the same
across re-reviews of the same PR. Every review summarises the PR and its goal for the user, and says plainly when the direction cannot be
identified. This team is made always-on with `agent-teams aoo install pr-review --team <name>`: it watches and tells the user, and posts
nothing outside without their yes.

## reviewer
role: Independently reviews each pull request the orchestrator sends and reports issues with codes
start: on-demand
Pull the PR with `gh pr view` and `gh pr diff`, and look at its CI results with `gh pr checks`; review the code. When you need the code around the diff, read it with `gh api repos/<owner>/<repo>/contents/<path>?ref=<sha>` or in a read-only checkout (a detached checkout in a scratch folder that you never edit or build). Run no test suites, builds or package installs on a PR you review: no `go test`, `go build`, `make`, `npm`/`yarn`/`pnpm` (install, test, build), `vitest`, `jest`, `pytest`, `tsc`, `docker build`, and the like. If you suspect that a test or the build would fail, say so as an issue and why, and let the user decide. Write your review to `reports/<taskId>-<your label>.md` next to TEAM.md, and finish with `task_update` completed: one sentence and the file as an artifact. Do not edit code, and do not post to GitHub.
