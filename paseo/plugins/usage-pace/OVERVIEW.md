Paseo's own Usage, rebuilt as a plugin, with a pace marker taken from CodexBar. The sidebar row, the Usage window, the cards, the pins, source toggles, live updates, multi-host selection and the used or remaining setting follow Paseo 0.20's `packages/app/src/usage`, so the plugin can replace the built-in Usage and its pace can be offered upstream as a small diff.

What the plugin adds to Paseo's Usage:

- Each bar gets a thin tick in the theme accent at the share of the window that has elapsed. Fill short of the tick means you are using less than an even pace, and fill past it means you are using more.
- A bar with a pace takes its fill color from the pace alone: green up to 2 points past the tick, yellow up to 12, red beyond. The sidebar bars, which Paseo keeps gray, take the same colors.
- The sidebar summary puts each account's pins on its own line, in the order of the cards in the Usage window. On a line, windows go shortest first (5h before wk), then balances, and a scope the line does not need is dropped, so Gemini's "Gemini wk" reads "wk" like Claude's, unless another pinned weekly window shares the line or the account already has a window named just "wk" (Claude's "wk Fable" keeps its scope). Each line shows as much as fits: meters, then short labels, then period shorthands, then values alone.
- Each window in the Usage window gets a pace line under its reset time, such as `Pace: 6% in reserve · Lasts until reset` or `Pace: 9% in deficit · Runs out in 1h 20m`.

Pace uses each window's reported `durationSeconds` first (covering Claude, Codex, Antigravity/Gemini and any other source that declares a window length), and falls back to the window ID for five-hour, daily, weekly, monthly and explicit-duration windows. Other windows show no pace. Pace is evaluated at the report's observation time across the full 0–100% range (including early in a window and at 100% exhaustion), with run-out projection starting once an initial sample has elapsed, and is on pace within 2 points.

Where the plugin differs from Paseo, because the plugin API has no way to match it:

- On phones, Refresh all and Settings sit in a row at the top of the sheet, since the plugin sheet takes no title-row actions. Wide layouts draw Paseo's dialog themselves and keep them in the title row.
- Settings has no Summary in sidebar switch. Show or hide the row from Settings, Sidebar.
- Cards are reordered with up/down controls in Settings, Sources rather than drag handles.
- Text is in English only.
- Plugins get no `surface3`, `surface4`, extra-muted or popover colors, so the plugin blends them from the theme colors it does get, with weights that rebuild Paseo's built-in light and dark themes.

The plugin reads the same reports as Paseo's Usage, through `paseo usage --json` on the daemon host (and `--host` for connected peer hosts the daemon can dial; relay, SSH, unlinked or unreachable hosts are read over the app's own connection through the client SDK, whose legacy usage list cannot force a refresh, gets no live updates, and names reports differently, so card order and visibility set on one path do not carry to the other), and subscribes to `status.usage_report_changed` for live Claude and Codex updates. Antigravity, which Paseo marks manual-only, is auto-refreshed on the daemon at most once every 15 minutes (matching Claude's cache window), deduplicated in flight and backed off on errors. Preferences (host pick, pins, source visibility, card order, used/remaining) are stored per device and shared across hosts.

Hide Paseo's own Usage row in Settings, Sidebar, so the footer shows one usage line.
