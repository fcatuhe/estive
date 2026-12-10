# estive

Agent configuration, shared skills, Pi extensions, and Paseo plugins, deployed with [mise](https://mise.jdx.dev/) `[dotfiles]` on top of host-specific dotfiles.

## Apply

```bash
gh repo clone fcatuhe/estive ~/fcode/estive
cd ~/fcode/estive
mise trust
mise bootstrap
```

To replace existing files in `$HOME` on first apply, pass `--force-dotfiles`. Afterwards:

```bash
mise -C ~/fcode/estive dot status      # check which symlinks are out of sync
mise -C ~/fcode/estive dot apply       # re-apply symlinks
mise -C ~/fcode/estive run config:diff # inspect Pi and Paseo config changes
mise -C ~/fcode/estive run config:apply
mise -C ~/fcode/estive run paseo:tailscale # optional: set local Paseo listen/hostnames from live tailscale
```

## Layout

| Path | Target | Role |
| --- | --- | --- |
| [`skills/`](./skills/) | `~/.agents/skills/*` (`symlink-each`) | Shared skills for Antigravity, Pi, Codex, and other agents; preserves Paseo's own `paseo*` skills in `~/.agents/skills`. |
| [`config/antigravity/skills.json`](./config/antigravity/skills.json) | `~/.gemini/config/skills.json` | Points Antigravity at `~/.agents/skills`. |
| [`config/pi/`](./config/pi/) | `~/.pi/agent/*` | Shared Pi defaults (merged into `~/.pi/agent/settings.json` to preserve host state like `deviceId` and `theme`), plus symlinked model shortcuts, subagents config, and byline config. |
| [`config/paseo/config.json`](./config/paseo/config.json) | `~/.paseo/config.json` (merged by `config:apply`) | Shared Paseo daemon, provider, profile, and feature defaults; preserves host-local `daemon.listen`, `daemon.hostnames`, and installed plugins (install `estive` from GitHub with `paseo plugin add git:fcatuhe/estive:paseo/plugins/estive`). |
| [`config/paseo/shortcuts.json`](./config/paseo/shortcuts.json) | Paseo Local Storage (`mise run paseo:shortcuts:*`) | Paseo desktop keyboard shortcut overrides, diffed, dumped, and applied via [`paseo/shortcuts/`](./paseo/shortcuts/). |
| [`extensions/`](./extensions/) | Loaded by Pi via `package.json` | House policies, footer/UI helpers, model shortcuts, subscription auth/search, and session helpers. |
| [`prompts/`](./prompts/) | Loaded by Pi via `package.json` | Slash prompts (`/land`, `/rails-review`). |
| [`paseo/`](./paseo/README.md) | Pi loadout + Paseo plugin | Paseo tool loadout extension and the `estive` companion plugin, with per-host live toggles for everyday chat, workstation, and VPS workflows. |
| [`pi-token-refresher/`](./pi-token-refresher/README.md) | systemd user timer | Refreshes Pi OAuth and MCP tokens before expiry; linked and enabled by `mise bootstrap` on Linux. |
| [`skills-available/`](./skills-available/) | Opt-in only | Extra skills (`brave-search`, `exa-search`) not linked by default. |

## Skills

| Skill | What it does |
| --- | --- |
| [`worktree/`](./skills/worktree/SKILL.md) | Paseo worktree creation, branch naming, and new-worktree setup. |
| [`pull-request/`](./skills/pull-request/SKILL.md) | Branch name, title convention, body structure, and `refs/assets/github` screenshots for a PR. |
| [`land/`](./skills/land/SKILL.md) | Watches merge-commit CI/deploy runs, checks the app, cleans worktree and branch, and archives the Paseo session. |
| [`agent-browser/`](./skills/agent-browser/SKILL.md) | Headed Chrome on a shared logged-in profile, one tab per agent, for the `agent-browser` CLI. |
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
