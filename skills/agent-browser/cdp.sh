#!/usr/bin/env bash
set -euo pipefail

config_file="$HOME/.agent-browser/config.json"

attached_cdp_port() {
  if [ -n "${AGENT_BROWSER_CDP_PORT:-}" ]; then
    printf '%s\n' "$AGENT_BROWSER_CDP_PORT"
    return 0
  fi
  [ -f "$config_file" ] || return 1
  # Dedicated profile configs created by setup.sh always set "profile"; attached-CDP configs omit it.
  if node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(c.profile ? 1 : 0)' "$config_file" 2>/dev/null; then
    local flags="$HOME/.config/brave-origin-flags.conf"
    if [ -f "$flags" ]; then
      local parsed
      parsed=$(sed -nE 's/^--remote-debugging-port=([0-9]+).*/\1/p' "$flags" | head -n1 || true)
      if [ -n "$parsed" ]; then
        printf '%s\n' "$parsed"
        return 0
      fi
    fi
    printf '9222\n'
    return 0
  fi
  return 1
}

get_ws_url() {
  local endpoint="http://127.0.0.1:$1/json/version"
  curl -fsS "$endpoint" 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (c) => (s += c));
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        if (j.webSocketDebuggerUrl) process.stdout.write(j.webSocketDebuggerUrl + "\n");
        else process.exit(1);
      } catch {
        process.exit(1);
      }
    });
  '
}

if port=$(attached_cdp_port); then
  if ws=$(get_ws_url "$port"); then
    printf '%s\n' "$ws"
    exit 0
  fi
  if [ "${AGENT_BROWSER_NO_LAUNCH:-}" = "1" ]; then
    echo "✗ Browser CDP is not running on 127.0.0.1:${port}" >&2
    exit 1
  fi
  if command -v omarchy-launch-browser >/dev/null 2>&1; then
    omarchy-launch-browser >/dev/null 2>&1 &
    for _ in $(seq 1 40); do
      if ws=$(get_ws_url "$port"); then
        printf '%s\n' "$ws"
        exit 0
      fi
      sleep 0.35
    done
  elif systemctl --user list-unit-files dev.mise.brave-origin.service >/dev/null 2>&1; then
    systemctl --user start dev.mise.brave-origin.service >/dev/null 2>&1 || true
    for _ in $(seq 1 40); do
      if ws=$(get_ws_url "$port"); then
        printf '%s\n' "$ws"
        exit 0
      fi
      sleep 0.35
    done
  fi
  echo "✗ Browser CDP did not come up on 127.0.0.1:${port}" >&2
  exit 1
fi

if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] && [ -S /tmp/.X11-unix/X99 ]; then
  export DISPLAY=:99
fi

if url=$(agent-browser --session agent-browser get cdp-url 2>/dev/null) && [ -n "$url" ]; then
  printf '%s\n' "$url"
  exit 0
fi

keeper="$HOME/.agent-browser/keeper.html"
if [ -f "$keeper" ]; then
  agent-browser --session agent-browser open "file://$keeper" >/dev/null
fi
agent-browser --session agent-browser get cdp-url
