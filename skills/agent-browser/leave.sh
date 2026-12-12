#!/usr/bin/env bash
set -euo pipefail

[ $# -eq 1 ] || {
  echo "✗ Usage: leave.sh <session>" >&2
  exit 1
}
you=$1
script_dir=$(cd "$(dirname "$0")" && pwd)
profile=$HOME/.agent-browser/profiles/agent-browser
config_file=$HOME/.agent-browser/config.json
state=${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/agent-browser}
state=${state:-$HOME/.agent-browser}

[ "$you" != agent-browser ] || {
  echo "✗ The agent-browser session owns the browser, leave your own session instead" >&2
  exit 1
}

set -- "$state/$you".*
[ -e "$1" ] || {
  echo "✗ No session $you in $state" >&2
  exit 1
}

attached_mode=0
if [ -n "${AGENT_BROWSER_CDP_PORT:-}" ]; then
  attached_mode=1
elif [ -f "$config_file" ] && node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(c.profile ? 1 : 0)' "$config_file" 2>/dev/null; then
  attached_mode=1
fi

cdp=""
if [ "$attached_mode" -eq 1 ]; then
  cdp=$(AGENT_BROWSER_NO_LAUNCH=1 "$script_dir/cdp.sh" 2>/dev/null || true)
elif pgrep -f "user-data-dir=$profile" >/dev/null; then
  cdp=$(agent-browser --session agent-browser get cdp-url)
fi

if [ -n "$cdp" ]; then
  if ! closed=$(agent-browser --session "$you" --cdp "$cdp" tab close 2>&1); then
    case "$closed" in
      *"✗ tab_gone:"*) ;;
      *)
        echo "$closed" >&2
        exit 1
        ;;
    esac
  fi
  agent-browser --session "$you" --cdp "$cdp" close >/dev/null
elif [ -e "$state/$you.pid" ] && kill -0 "$(cat "$state/$you.pid")" 2>/dev/null; then
  kill "$(cat "$state/$you.pid")"
fi

rm -f "$state/$you".*
echo "✓ Left $you: tab closed, session cleared"
