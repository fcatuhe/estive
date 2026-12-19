Unified Paseo companion plugin that bundles ten features inside one plugin process, grouped under Settings → Estive into General, Workstation, and VPS sections:

**General**
- **Token rate**: live TTFT and decoding speed beside Paseo's turn timer, plus per-response summaries in the chat timeline.
- **Usage pace**: Paseo's Usage view with pace markers showing whether each limit lasts until reset.
- **Agent chime**: short herdr chimes when a foreground agent finishes a turn or asks for permission (configured under Settings → Chime).
- **Model fallback** *(opt-in)*: switches model or provider on quota failures and skips exhausted targets on new agents (configured under Settings → Fallback).
- **MCP servers** *(opt-in)*: injects MCP servers across Antigravity, Claude, Codex, and Pi (codemode) from one host config with OAuth 2.1 CIMD (paste-URL or loopback callback) and a blind localhost refresh proxy (configured under Settings → MCP).
- **Agent policy** *(opt-in)*: appends house rules (`Writing`, `Git`, `Rails`, `Byline`) to each interactive agent's system prompt on open via `agent.open.before`, with automatic `.git` and Rails repo detection and inline sub-toggles under Settings → Estive → Policy.
- **Auto tab name** *(opt-in)*: auto-names untitled agent tabs to a compact 2–3 word sentence-case title right on the first prompt (falling back to the first reply for vague prompts) using Paseo's configured metadata generation model, plus an "Auto-rename tab" Command Center action.

**Workstation** *(opt-in)*
- **Page scroll**: Page Up and Page Down scroll the agent chat even while the message box has focus.
- **Omarchy theme**: follows the active Omarchy desktop theme live with readable contrast.

**VPS** *(opt-in)*
- **Host monitor**: sidebar CPU, RAM, disk, and daemon RPC latency (`Offline` when unreachable), with a 3-minute sparkline popover and per-disk breakdown.
- **Remote screen**: interactive VNC workspace panel and full-screen view streamed as raw binary over Paseo's relay (on-demand `x11vnc` over a private Unix socket + bundled `noVNC` in `HtmlFrame`) for the host's virtual `:99` display and Brave Origin browser.
- **Agent airial**: isolates matching Linux agents and terminals with bubblewrap, rootless `pasta` loopback isolation, per-airial AI model toggles, Bitwarden CLI (`bw` auto-unlocked via `$CREDENTIALS_DIRECTORY/bw-master`, `passwordFile`, or `passwordCommand`) folder and individual secret selection injected through blind SSH agent and selective HTTPS/GitHub proxies, per-airial shared MCP server allowlists (with per-server blind proxy isolation), and a filtered D-Bus Secret Service proxy (configured under Settings → Airial).
- **Telegram bridge**: bridges Telegram DMs, groups, and Forum topics (`perTopicSessions` + `topicOverrides`) to persistent Paseo agents over long polling with Bitwarden bot token lookup (`botTokenBitwardenItem`), voice STT, inbound photos/documents/albums (saved under `<workspaceCwd>/.telegram-inbox/` and forwarded to the agent as images or file references; `receiveMedia: false` disables), live progress previews, `/status` / `/new` / `/stop` commands, and configurable model shortcut commands (default `/neon`, `/opus`, `/sol`, configured under Settings → Telegram).

Disabling a feature tears down its watchers, secret proxies, Telegram polling loops, and client listeners without reloading Paseo (already-running sandboxed agent processes remain wrapped until closed).
