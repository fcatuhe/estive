Unified Paseo companion plugin that bundles nine features inside one plugin process, grouped under Settings → Estive into General, Workstation, and VPS sections:

**General**
- **Token rate**: live TTFT and decoding speed beside Paseo's turn timer, plus per-response summaries in the chat timeline.
- **Usage pace**: Paseo's Usage view with pace markers showing whether each limit lasts until reset.
- **Agent chime**: short herdr chimes when a foreground agent finishes a turn or asks for permission.
- **Model fallback** *(opt-in)*: automatically switches model or Paseo provider in-session when a turn fails due to quota, rate-limit, or capacity errors, and preempts known exhausted targets when creating new agents or subagents (configured under Settings → Fallback).

**Workstation** *(opt-in)*
- **Page scroll**: Page Up and Page Down scroll the agent chat even while the message box has focus.
- **Omarchy theme**: follows the active Omarchy desktop theme live with readable contrast.

**VPS** *(opt-in)*
- **Host monitor**: sidebar CPU, RAM, disk, and daemon RPC latency (`Offline` when unreachable), with a 3-minute sparkline popover and per-disk breakdown.
- **Agent sandbox**: isolates matching Linux agents and terminals with bubblewrap, rootless `pasta` loopback isolation, and a filtered D-Bus Secret Service proxy (configured under Settings → Sandbox).
- **Telegram bridge**: bridges Telegram DMs, groups, and Forum topics (`perTopicSessions` + `topicOverrides`) to persistent Paseo agents over long polling with voice STT, live progress previews, and `/status` / `/new` / `/stop` commands (configured under Settings → Telegram).

Disabling a feature tears down its watchers, secret proxies, Telegram polling loops, and client listeners without reloading Paseo (already-running sandboxed agent processes remain wrapped until closed).
