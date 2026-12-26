# Agent rules for gmail-desktop

## Finishing work (default)

`production` is the only long-lived branch. The owner has pre-authorized agents to
merge their own finished PRs here. Do not stop at an open PR or ask whether to merge.

1. Branch from `origin/production`. If the checkout has changes you did not make, use a
   separate worktree. Never stash, commit or discard someone else's work.
2. Run `npm test` and `node --check` on changed JS files, and exercise the change in the
   app. List what you ran in the PR.
3. Get an independent reviewer agent to review the exact commit. Fix and re-review until
   it returns `VERDICT: APPROVED`. Any new commit needs a new review.
4. Push and open a PR into `production`. Never push to `production` directly.
5. GitHub does not let an author approve their own PR, so record the verdict instead:
   `gh pr comment <N> --body "Independent reviewer agent: VERDICT: APPROVED at <sha>"`
6. Merge that exact commit: `gh pr merge <N> --merge --match-head-commit <sha>`
7. GitHub deletes the remote branch. Remove your worktree if you made one, then run
   `git fetch --prune` and `git branch -d <branch>`. Never use `-D`; if `-d` refuses,
   find out what is unmerged.

Merge only a PR you opened for the current task, from a branch in this repo
(`gh pr view <N> --json isCrossRepository` must be false). Never automatically approve or
merge a fork's or another person's PR. Leave the PR open and tell the owner if review
fails five times, a check fails, or the change needs an owner decision.

This repo is public. Never commit or package `cookies.json` or other credentials.
Publishing a release always needs the owner's explicit request.
