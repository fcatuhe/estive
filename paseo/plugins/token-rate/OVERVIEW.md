# Token rate

Live TTFT and decoding speed beside Paseo's turn timer while an agent works, plus a persisted token rate line at the end of each completed response.

## How it works

The daemon observes each active agent's timeline stream (`turn_started`, streamed assistant and reasoning text, tool calls, permission waits, `usage_updated`, and `turn_completed`). Final token rate divides output tokens by net model time (TTFT + decode, excluding the time any tool runs or a permission prompt waits, counted once when they overlap; permission waits are not shown). When the provider reports usage during or right after a turn, numbers are exact and calibrate a per-model characters-per-token ratio; otherwise output tokens are estimated from streamed text and marked with `≈`.

While a turn runs, the plugin shows `TTFT` followed by live `tok/s` and, once the turn has run a tool, a `tool` time counter, right beside Paseo's own elapsed timer, leaving the timer untouched. When a turn completes, the daemon appends a compact `token-rate` row to the agent's canonical timeline (`TTFT … · … tok/s · … out · …% cached`), with full timing, input tokens, and model calls on hover.

## Requirements

Paseo 0.20.0 or later. Works with all Paseo providers on desktop, web, iOS, and Android. Reads live agent streams and appends plugin timeline rows; makes no network requests and writes no files outside Paseo's timeline.
