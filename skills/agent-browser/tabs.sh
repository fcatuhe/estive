#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
profile=$HOME/.agent-browser/profiles/agent-browser
config_file=$HOME/.agent-browser/config.json
state=${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/agent-browser}
state=${state:-$HOME/.agent-browser}

attached_mode=0
if [ -n "${AGENT_BROWSER_CDP_PORT:-}" ]; then
  attached_mode=1
elif [ -f "$config_file" ] && node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(c.profile ? 1 : 0)' "$config_file" 2>/dev/null; then
  attached_mode=1
fi

if [ "$attached_mode" -eq 1 ]; then
  cdp=$(AGENT_BROWSER_NO_LAUNCH=1 "$script_dir/cdp.sh")
  unowned="(user)"
else
  pgrep -f "user-data-dir=$profile" >/dev/null || {
    echo "✗ The browser is not running" >&2
    exit 1
  }
  cdp=$(agent-browser --session agent-browser get cdp-url)
  unowned="(none)"
fi

CDP=$cdp STATE=$state KEEPER="file://$HOME/.agent-browser/keeper.html" UNOWNED=$unowned node <<'JS'
const fs = require("fs")
const { CDP, STATE, KEEPER, UNOWNED } = process.env

const owners = new Map()
if (fs.existsSync(STATE)) {
  for (const file of fs.readdirSync(STATE)) {
    if (!file.endsWith(".target")) continue
    try {
      const targetId = JSON.parse(fs.readFileSync(`${STATE}/${file}`, "utf8")).targetId
      if (targetId) owners.set(targetId, file.slice(0, -".target".length))
    } catch {}
  }
}

fetch(CDP.replace(/^ws:\/\/([^/]+)\/.*$/, "http://$1/json/list"))
  .then((response) => response.json())
  .then((targets) => {
    const rows = targets
      .filter((target) => target.type === "page")
      .map((target) => [target.url === KEEPER ? "(keeper)" : (owners.get(target.id) ?? UNOWNED), target.url])
    if (rows.length === 0) return
    const width = Math.max(...rows.map(([owner]) => owner.length))
    for (const [owner, url] of rows) console.log(`${owner.padEnd(width)}  ${url}`)
  })
JS
