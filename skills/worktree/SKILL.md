---
name: worktree
description: Create a git worktree in Paseo with the branch naming convention and repo setup. Use when starting a branch, isolating work in a worktree, or preparing changes for a pull request.
---

# Worktree

- Create worktrees with Paseo's `create_workspace` (`isolation: "worktree"`, `mode: "branch-off"`, `baseBranch: "origin/main"`), so Paseo tracks and archives them. Never run `git worktree add`.
- Name the branch `<type>-<slug>`: 2-4 lowercase words joined by hyphens, no `/`, no issue number (e.g. `feat-exempt-user-role`).
- Run the repo's setup from its `AGENTS.md` in the new worktree to link untracked files (such as `config/master.key`).
