---
name: pull-request
description: Open a pull request, from branch name to title, body, and screenshots. Use when creating a PR branch, opening a PR with gh, or writing or rewriting a PR title or description.
---

# Pull request

The owner merges.

## Branch

- Create worktrees with Paseo's `create_workspace` (`isolation: "worktree"`, `mode: "branch-off"`, `baseBranch: "origin/main"`). Never run `git worktree add`.
- Format: `<type>-<slug>` — 2-4 lowercase words joined by hyphens, no `/`, no issue number (e.g. `feat-exempt-user-role`).

## Title

`<type>(<scope>): <description>` — imperative verb + what changes for the user or operator (not files touched), lowercase, no trailing period.

- **Types:** `feat`, `fix`, `ui`, `content`, `refactor`, `test`, `docs`, `perf`, `infra`, `deps`
- **Scope:** domain changed (optional; recommended for `feat`, `fix`, `ui`, `refactor`, `perf`). Match the repo's README/`AGENTS.md` or `gh pr list --state all` / `git log`.
- **Examples:** `feat(auth): exempt a customer from the subscription`, `ui(calendar): lift the opening bar to the day`

## Description

Omit empty sections (never write "N/A"). Keep this order:

| Section | When | Content |
| --- | --- | --- |
| Summary | Always | Problem, change, outcome (one short paragraph). |
| User flow | Usually | Entry, completion, exit, and error paths. |
| Behavior changes | Always | Compact before/after table. |
| Visual changes | If visible | Screenshots (see below). If nothing visible changed, note that in one line. |
| Implementation notes | Always | Key architectural decisions, not a file list. |
| Design decisions | If useful | Alternatives rejected and why. |
| Data and rollout | If applicable | Migrations, backfills, flags, config, deploy order. |
| Risks and edge cases | Substantial | Concurrency, permissions, failure/recovery. |
| Tests | Always | Covered behavior, unit through system. |

## Screenshots

Required for any visible change (UI, email, PDF, error message): every step of a new flow (plus empty/error/denied), before/after on the same data for changed screens, and every distinct viewport (phone included).

Store on `refs/assets/github` (never a branch) under `pr/<number>-<branch>/` (`/` replaced with `-`), numbered in display order (`01-home.png`, `02-home-phone.png`). Open the PR first to get `<number>`, push assets, then `gh pr edit <number> --body-file`.

```sh
ref=refs/assets/github
dir=pr/<number>-$(git branch --show-current | tr / -)
export GIT_INDEX_FILE=$(mktemp -d)/index
git fetch -q origin "+$ref:$ref"
git read-tree "$ref"
for f in shots/*.png; do
  git update-index --add --cacheinfo 100644,"$(git hash-object -w "$f")","$dir/$(basename "$f")"
done
commit=$(git commit-tree "$(git write-tree)" -p "$ref" -m "docs: screenshots for pull request <number>")
git push -q origin "$commit:$ref"
unset GIT_INDEX_FILE
```

First time in a repo: `git push origin "$(git commit-tree "$(git mktree </dev/null)" -m 'docs: assets root')":refs/assets/github`.

Link via `/raw/` at `<commit>` (never `raw.githubusercontent.com`, which breaks in private repos):
`https://github.com/<owner>/<repo>/raw/<commit>/pr/<number>-<branch>/01-home.png`

Footer: `Screenshots live on refs/assets/github under pr/<number>-<branch>/.`
