# estive

Paseo companion plugin and shared agent skills, deployed with [mise](https://mise.jdx.dev/) `[dotfiles]` alongside [borde](https://github.com/fcatuhe/borde).

## Apply

```bash
gh repo clone fcatuhe/estive ~/repos/estive
cd ~/repos/estive
mise trust
mise bootstrap
```

To replace existing files in `$HOME` on first apply, pass `--force-dotfiles`. Afterwards:

```bash
mise -C ~/repos/estive dot status      # check which symlinks are out of sync
mise -C ~/repos/estive dot apply       # re-apply symlinks
```

Install the Paseo plugin from GitHub:

```bash
paseo plugin add git:fcatuhe/estive:paseo/plugins/estive
```

## Layout

| Path | Target | Role |
| --- | --- | --- |
| [`skills/`](./skills/) | `~/.agents/skills/*` (`symlink-each`) | Shared skills for Antigravity, Claude, Codex, and other agents; preserves Paseo's own `paseo*` skills in `~/.agents/skills`. |
| [`config/antigravity/skills.json`](./config/antigravity/skills.json) | `~/.gemini/config/skills.json` | Points Antigravity at `~/.agents/skills`. |
| [`paseo/plugins/estive/`](./paseo/plugins/estive/OVERVIEW.md) | Paseo plugin | Unified companion plugin with per-host live toggles for everyday chat, workstation, and VPS workflows (Token rate, Usage pace, Agent chime, Model lineup, MCP servers, Page scroll, Omarchy theme, Host monitor, Agent airial + Bitwarden blind proxies, Telegram bridge). |
| [`paseo/shortcuts/`](./paseo/shortcuts/) | CLI (`--file <path>`) | Diff, dump, and apply Paseo desktop keyboard shortcut overrides against Paseo's Local Storage (personal overrides live in `borde`). |
| [`skills-available/`](./skills-available/) | Opt-in only | Extra skills (`brave-search`, `exa-search`) not linked by default. |

## Skills

| Skill | What it does |
| --- | --- |
| [`worktree/`](./skills/worktree/SKILL.md) | Paseo worktree creation, branch naming, and new-worktree setup. |
| [`pull-request/`](./skills/pull-request/SKILL.md) | Branch name, title convention, body structure, and `refs/assets/github` screenshots for a PR. |
| [`land/`](./skills/land/SKILL.md) | Watches merge-commit CI/deploy runs, checks the app, cleans worktree and branch, and archives the Paseo session. |
| [`agent-browser/`](./skills/agent-browser/SKILL.md) | Headed browser automation via `agent-browser` (dedicated profile or attached CDP on `127.0.0.1:9222`), one pinned tab per agent. |
| [`azade/`](./skills/azade/SKILL.md) | Azade's voice, loaded from `azade-c/azade`, for external messages and published text. |
| [`rails-review/`](./skills/rails-review/SKILL.md) | Rails review cited against the repo, the installed Rails gem source, and Fizzy, Campfire, and Writebook. |
| [`gog/`](./skills/gog/SKILL.md) | Google Workspace automation through `gog` (vendored from `openclaw/gogcli`). |

## Development

```bash
npm install
npx biome ci .
npm test
for plugin in paseo/plugins/*/; do (cd "$plugin" && npm ci && npm run typecheck) || exit 1; done
```

## License

MIT
