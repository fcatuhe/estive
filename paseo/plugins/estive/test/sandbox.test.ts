import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  SANDBOX_METADATA_KEY,
  assertSafeSandboxCwd,
  buildBwrapWrap,
  isExecutable,
  isPathWithin,
  matchSandboxRule,
  resolveSandboxRoot,
  stripPaseoMcp,
} from "../server/agent-sandbox/sandbox.ts";
import { SecretProxyManager } from "../server/agent-sandbox/secret-proxy.ts";
import { sandboxSettingsSchema } from "../shared/agent-sandbox/settings.ts";

function canRunBwrap(): boolean {
  if (process.platform !== "linux" || !isExecutable("/usr/bin/bwrap")) return false;
  try {
    execFileSync("/usr/bin/bwrap", ["--unshare-user", "--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function canRunPasta(): boolean {
  if (!canRunBwrap() || !isExecutable("/usr/bin/pasta")) return false;
  try {
    execFileSync(
      "/usr/bin/pasta",
      [
        "-q",
        "--config-net",
        "--no-map-gw",
        "--map-host-loopback",
        "none",
        "-D",
        "none",
        "-t",
        "none",
        "-u",
        "none",
        "-T",
        "none",
        "-U",
        "none",
        "--",
        "/bin/true",
      ],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

function canRunSecretProxy(): boolean {
  if (process.platform !== "linux") return false;
  try {
    execFileSync("dbus-daemon", ["--version"], { stdio: "ignore" });
    execFileSync("python3", ["-c", "import dbus, gi.repository.GLib"], { stdio: "ignore" });
    execFileSync(
      "busctl",
      [
        "--user",
        "call",
        "org.freedesktop.secrets",
        "/org/freedesktop/secrets",
        "org.freedesktop.Secret.Service",
        "ReadAlias",
        "s",
        "default",
      ],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

describe("agent-sandbox", () => {
  const baseSettings = sandboxSettingsSchema.parse({
    enabled: true,
    bwrapPath: "/usr/bin/bwrap",
    rules: [
      {
        id: "huttix",
        label: "Huttix",
        enabled: true,
        match: {
          workspaceIds: ["wks_huttix"],
          cwdPrefixes: ["~/Work/huttix"],
          metadataKey: "huttix",
        },
        providerAuthBinds: [{ host: "~/.huttix-pi-auth", sandbox: "~/.pi" }],
        extraRoBinds: ["~/.local/share/mise"],
        unshareNet: false,
        allowPaseoMcp: false,
      },
    ],
  });

  it("checks path boundaries strictly, resolves symlinks, and rejects dangerous cwds", () => {
    assert.equal(isPathWithin("/home/azade/Work/huttix", "~/Work/huttix", "/home/azade"), true);
    assert.equal(isPathWithin("/home/azade/Work/huttix/notes", "~/Work/huttix", "/home/azade"), true);
    assert.equal(isPathWithin("/home/azade/Work/huttix-evil", "~/Work/huttix", "/home/azade"), false);

    // Symlink resolution prevents bypassing prefix checks or escaping to $HOME
    const fakeReal = (p: string) => (p === "/home/azade/Projects/escape" ? "/home/azade" : p);
    assert.equal(isPathWithin("/home/azade/Projects/escape", "~/Projects", "/home/azade", fakeReal), false);
    assert.throws(() => assertSafeSandboxCwd("/", "/home/azade", (p) => p), /root directory/);
    assert.throws(() => assertSafeSandboxCwd("/home/azade", "/home/azade", (p) => p), /host home/);
    assert.throws(() => assertSafeSandboxCwd("/home", "/home/azade", (p) => p), /host home/);
    assert.throws(() => assertSafeSandboxCwd("/home/azade/.ssh", "/home/azade", (p) => p), /sensitive host path/);
    assert.throws(() => assertSafeSandboxCwd("/home/azade/.paseo", "/home/azade", (p) => p), /sensitive host path/);
    assert.throws(() => assertSafeSandboxCwd("/etc", "/home/azade", (p) => p), /sensitive system directory/);
    assert.throws(() => assertSafeSandboxCwd("/home/azade/Projects/escape", "/home/azade", fakeReal), /host home/);
    assert.doesNotThrow(() => assertSafeSandboxCwd("/home/azade/Work/huttix", "/home/azade", (p) => p));
  });

  it("matches rules by workspaceId, cwd prefix, metadataKey, and forced metadata without metadata downgrade", () => {
    const multiSettings = sandboxSettingsSchema.parse({
      enabled: true,
      bwrapPath: "/usr/bin/bwrap",
      rules: [
        baseSettings.rules[0],
        {
          id: "relaxed",
          label: "Relaxed",
          enabled: true,
          match: { cwdPrefixes: ["~/Scratch"] },
        },
      ],
    });
    assert.equal(matchSandboxRule(baseSettings, { workspaceId: "wks_huttix" }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { cwd: "/home/azade/Work/huttix/sub" }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { metadata: { huttix: true } }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { metadata: { [SANDBOX_METADATA_KEY]: "huttix" } }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { cwd: "/home/azade/Projects/other" }, "/home/azade"), null);
    // Crafted metadata pointing to "relaxed" cannot downgrade a workspace matched by cwd rule "huttix"
    assert.equal(
      matchSandboxRule(multiSettings, { cwd: "/home/azade/Work/huttix", metadata: { [SANDBOX_METADATA_KEY]: "relaxed" } }, "/home/azade")
        ?.id,
      "huttix",
    );
  });

  it("builds a complete bwrap launch wrap with tmpfs HOME, private /tmp, clearenv, and auth binds", () => {
    const rule = baseSettings.rules[0];
    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      rule: { ...rule, unshareNet: true },
      cwd: "/home/azade/Work/huttix",
      homeDir: "/home/azade",
      xdgRuntimeDir: "/run/user/1000",
      hostEnv: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-secret", BW_SESSION: "bw-secret" },
      pathExists: (p) =>
        p === "/usr" || p === "/lib" || p === "/etc" || p === "/home/azade/.huttix-pi-auth" || p === "/home/azade/.local/share/mise",
      resolveRealPath: (p) => p,
    });

    assert.equal(wrap[0], "/usr/bin/bwrap");
    assert.ok(wrap.includes("--new-session"));
    assert.ok(wrap.includes("--unshare-net"));
    assert.ok(wrap.includes("--clearenv"));
    // Private /tmp must use --tmpfs, never --bind /tmp /tmp
    const tmpIdx = wrap.indexOf("/tmp");
    assert.ok(tmpIdx > 0);
    assert.equal(wrap[tmpIdx - 1], "--tmpfs");
    assert.ok(wrap.includes("/home/azade"));
    assert.ok(wrap.includes("/run/user/1000"));
    assert.equal(wrap.includes("sk-ant-secret"), false);
    assert.equal(wrap.includes("bw-secret"), false);
    assert.equal(wrap[wrap.length - 1], "--");

    const ptyWrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      rule,
      cwd: "/home/azade/Work/huttix",
      homeDir: "/home/azade",
      newSession: false,
      pathExists: () => false,
      resolveRealPath: (p) => p,
    });
    assert.equal(ptyWrap.includes("--new-session"), false);
  });

  it("strips only the paseo MCP server", () => {
    const stripped = stripPaseoMcp({
      paseo: { type: "http", url: "http://127.0.0.1:6767" },
      docs: { type: "http", url: "https://docs.example.com" },
    });
    assert.deepEqual(Object.keys(stripped), ["docs"]);
  });

  it("executes a real bwrap sandbox hiding host HOME, /tmp, and secret env while exposing workspace", {
    skip: !canRunBwrap(),
  }, () => {
    const workspace = mkdtempSync(join(tmpdir(), "paseo-sandbox-test-"));
    const hostTmpSentinel = join(tmpdir(), `paseo-host-tmp-sentinel-${process.pid}-${Date.now()}`);
    writeFileSync(hostTmpSentinel, "HOST_TMP_SECRET");
    try {
      writeFileSync(join(workspace, "hello.txt"), "huttix-ok");
      const wrap = buildBwrapWrap({
        bwrapPath: "/usr/bin/bwrap",
        rule: baseSettings.rules[0],
        cwd: workspace,
      });

      const out = execFileSync(
        wrap[0],
        [
          ...wrap.slice(1),
          "/bin/sh",
          "-c",
          `cat hello.txt && echo "|ssh=$(test -e "$HOME/.ssh" && echo LEAK || echo HIDDEN)|dbus=\${DBUS_SESSION_BUS_ADDRESS:-UNSET}|api=\${ANTHROPIC_API_KEY:-UNSET}|tmp=$(test -e "${hostTmpSentinel}" && echo LEAK || echo HIDDEN)|resolv=$(test -r /etc/resolv.conf && echo OK || echo BROKEN)"`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
            ANTHROPIC_API_KEY: "sk-ant-should-not-leak",
          },
        },
      );
      assert.match(out, /huttix-ok/);
      assert.match(out, /\|ssh=HIDDEN\|dbus=UNSET\|api=UNSET\|tmp=HIDDEN\|resolv=OK/);
      assert.equal(existsSync(join(workspace, "hello.txt")), true);
    } finally {
      rmSync(hostTmpSentinel, { force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("resolves real symlinks on disk when matching and refuses symlink to HOME", () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-symlink-test-"));
    try {
      const linkToHome = join(dir, "sneaky");
      symlinkSync(process.env.HOME ?? "/home/azade", linkToHome);
      assert.throws(
        () =>
          buildBwrapWrap({
            bwrapPath: "/usr/bin/bwrap",
            rule: baseSettings.rules[0],
            cwd: linkToHome,
            homeDir: process.env.HOME ?? "/home/azade",
          }),
        /host home/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports extraEnv, secretServiceAllowlist validation, and read-only filtered D-Bus proxy mount", () => {
    assert.throws(() =>
      sandboxSettingsSchema.parse({
        rules: [{ id: "bad", label: "Bad", match: {}, secretServiceAllowlist: [{}] }],
      }),
    );

    const parsed = sandboxSettingsSchema.parse({
      rules: [
        {
          id: "agy",
          label: "Antigravity",
          match: { cwdPrefixes: ["~/SandboxTest"] },
          extraEnv: { HTTP_PROXY: "http://127.0.0.1:8888", DBUS_SESSION_BUS_ADDRESS: "unix:path=/evil" },
          secretServiceAllowlist: [{ service: "gemini", username: "antigravity" }],
        },
      ],
    });
    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      rule: parsed.rules[0],
      cwd: "/home/azade/SandboxTest",
      homeDir: "/home/azade",
      xdgRuntimeDir: "/run/user/1000",
      secretProxySocketDir: "/run/user/1000/paseo-agent-sandbox/rule-abc/sock",
      pathExists: () => false,
      resolveRealPath: (p) => p,
    });

    const proxyIdx = wrap.indexOf("/run/user/1000/paseo-agent-sandbox/rule-abc/sock");
    assert.ok(proxyIdx > 0);
    assert.equal(wrap[proxyIdx - 1], "--ro-bind");
    assert.ok(wrap.includes("/run/user/1000/paseo-sandbox-secrets"));
    // Proxy DBUS_SESSION_BUS_ADDRESS must come AFTER extraEnv so extraEnv cannot override it
    const evilIdx = wrap.indexOf("unix:path=/evil");
    const proxyBusIdx = wrap.indexOf("unix:path=/run/user/1000/paseo-sandbox-secrets/bus");
    assert.ok(proxyBusIdx > evilIdx);
    assert.ok(wrap.includes("HTTP_PROXY"));
    assert.ok(wrap.includes("http://127.0.0.1:8888"));
  });

  it("filters org.freedesktop.secrets via a live private D-Bus proxy without leaking other keyring items", {
    skip: !canRunSecretProxy(),
  }, async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "paseo-secret-proxy-test-"));
    const manager = new SecretProxyManager(baseDir);
    try {
      const sockDir = await manager.ensureProxy("test-rule", [{ service: "gemini", username: "antigravity" }]);
      const proxyAddr = `unix:path=${join(sockDir, "bus")}`;
      const pyCheck = `
import json, os, dbus, dbus.bus

bus = dbus.bus.BusConnection(os.environ["PROXY_ADDR"])
svc = dbus.Interface(bus.get_object("org.freedesktop.secrets", "/org/freedesktop/secrets"), "org.freedesktop.Secret.Service")

# 1. SearchItems({}) must only return allowlisted items
unlocked, locked = svc.SearchItems({})
items = []
for p in list(unlocked) + list(locked):
    props = dbus.Interface(bus.get_object("org.freedesktop.secrets", p), "org.freedesktop.DBus.Properties")
    attrs = {str(k): str(v) for k, v in props.Get("org.freedesktop.Secret.Item", "Attributes").items()}
    items.append({"path": str(p), "attrs": attrs})

# 2. SearchItems for bitwarden must return empty
bw_u, bw_l = svc.SearchItems({"service": "bitwarden"})

# 3. Direct guess of an unmapped object path must fail
guess_blocked = False
try:
    bad = dbus.Interface(bus.get_object("org.freedesktop.secrets", "/org/freedesktop/secrets/collection/default/i/999"), "org.freedesktop.DBus.Properties")
    bad.Get("org.freedesktop.Secret.Item", "Attributes")
except dbus.DBusException:
    guess_blocked = True

# 4. CreateItem outside allowlist must be denied
create_blocked = False
out, sess = svc.OpenSession("plain", dbus.String(""))
try:
    col = dbus.Interface(bus.get_object("org.freedesktop.secrets", "/org/freedesktop/secrets/collection/default"), "org.freedesktop.Secret.Collection")
    col.CreateItem(
        {"org.freedesktop.Secret.Item.Label": "evil", "org.freedesktop.Secret.Item.Attributes": dbus.Dictionary({"service": "evil"}, signature="ss")},
        (sess, dbus.Array([], signature="y"), dbus.Array(b"x", signature="y"), "text/plain"),
        True,
    )
except dbus.DBusException:
    create_blocked = True
finally:
    dbus.Interface(bus.get_object("org.freedesktop.secrets", sess), "org.freedesktop.Secret.Session").Close()

# 4b. CreateItem with allowlisted attrs PLUS extra non-allowlisted attr (e.g. application=chrome) must be denied
extra_attr_blocked = False
out2, sess2 = svc.OpenSession("plain", dbus.String(""))
try:
    col = dbus.Interface(bus.get_object("org.freedesktop.secrets", "/org/freedesktop/secrets/collection/default"), "org.freedesktop.Secret.Collection")
    col.CreateItem(
        {"org.freedesktop.Secret.Item.Label": "sneaky", "org.freedesktop.Secret.Item.Attributes": dbus.Dictionary({"service": "gemini", "username": "antigravity", "application": "chrome"}, signature="ss")},
        (sess2, dbus.Array([], signature="y"), dbus.Array(b"x", signature="y"), "text/plain"),
        True,
    )
except dbus.DBusException:
    extra_attr_blocked = True
finally:
    dbus.Interface(bus.get_object("org.freedesktop.secrets", sess2), "org.freedesktop.Secret.Session").Close()

# 5. LockService must be denied; Unlock on already-unlocked default collection returns it without prompting
lock_blocked = False
try:
    svc.LockService()
except dbus.DBusException:
    lock_blocked = True

col_unlocked, col_prompt = svc.Unlock([dbus.ObjectPath("/org/freedesktop/secrets/collection/default")])
unlock_col_ok = str(col_prompt) == "/" and "/org/freedesktop/secrets/collection/default" in [str(p) for p in col_unlocked]

# 6. Direct property Get() works without enumerating Items via GetAll()
col_props = dbus.Interface(bus.get_object("org.freedesktop.secrets", "/org/freedesktop/secrets/collection/default"), "org.freedesktop.DBus.Properties")
col_label = str(col_props.Get("org.freedesktop.Secret.Collection", "Label"))
col_locked = bool(col_props.Get("org.freedesktop.Secret.Collection", "Locked"))

print(json.dumps({
    "items": items,
    "bwCount": len(bw_u) + len(bw_l),
    "guessBlocked": guess_blocked,
    "createBlocked": create_blocked,
    "extraAttrBlocked": extra_attr_blocked,
    "lockBlocked": lock_blocked,
    "unlockColOk": unlock_col_ok,
    "colLabel": col_label,
    "colLocked": col_locked,
}))
`;
      const raw = execFileSync("python3", ["-c", pyCheck], {
        encoding: "utf8",
        env: { ...process.env, PROXY_ADDR: proxyAddr },
      });
      const report = JSON.parse(raw) as {
        items: Array<{ path: string; attrs: Record<string, string> }>;
        bwCount: number;
        guessBlocked: boolean;
        createBlocked: boolean;
        extraAttrBlocked: boolean;
        lockBlocked: boolean;
        unlockColOk: boolean;
        colLabel: string;
        colLocked: boolean;
      };

      for (const item of report.items) {
        assert.equal(item.attrs.service, "gemini");
        assert.equal(item.attrs.username, "antigravity");
      }
      assert.equal(report.bwCount, 0);
      assert.equal(report.guessBlocked, true);
      assert.equal(report.createBlocked, true);
      assert.equal(report.extraAttrBlocked, true);
      assert.equal(report.lockBlocked, true);
      assert.equal(report.unlockColOk, true);
      assert.equal(report.colLabel, "Sandbox Filtered Keyring");
      assert.equal(report.colLocked, false);

      // Reconcile must stop the proxy if the rule's allowlist signature changes
      manager.reconcile([
        sandboxSettingsSchema.parse({
          rules: [{ id: "test-rule", label: "Updated", match: {}, secretServiceAllowlist: [{ service: "other" }] }],
        }).rules[0],
      ]);
      assert.equal(manager.activeCount(), 0);
    } finally {
      manager.stopAll();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("wraps bwrap inside pasta with upstream resolv.conf when isolateLoopback is enabled", () => {
    const parsed = sandboxSettingsSchema.parse({
      rules: [{ id: "iso", label: "Isolated", match: { cwdPrefixes: ["~/SandboxTest"] }, isolateLoopback: true }],
    });
    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      pastaPath: "/usr/bin/pasta",
      rule: parsed.rules[0],
      cwd: "/home/azade/SandboxTest",
      homeDir: "/home/azade",
      pathExists: (p) =>
        p === "/etc/resolv.conf" || p === "/run/systemd/resolve/stub-resolv.conf" || p === "/run/systemd/resolve/resolv.conf",
      resolveRealPath: (p) => (p === "/etc/resolv.conf" ? "/run/systemd/resolve/stub-resolv.conf" : p),
    });

    assert.equal(wrap[0], "/usr/bin/pasta");
    assert.ok(wrap.includes("--no-map-gw"));
    assert.ok(wrap.includes("--map-host-loopback"));
    assert.ok(wrap.includes("/usr/bin/bwrap"));
    const roIdx = wrap.indexOf("/run/systemd/resolve/resolv.conf");
    assert.ok(roIdx > 0);
    assert.equal(wrap[roIdx + 1], "/run/systemd/resolve/stub-resolv.conf");
  });

  it("blocks access to host 127.0.0.1 listeners inside pasta + bwrap", { skip: !canRunPasta() }, async () => {
    const workspace = mkdtempSync(join(tmpdir(), "paseo-sandbox-pasta-"));
    const server = createServer((socket) => {
      socket.end("HOST_LOOPBACK_LEAK");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    try {
      const rule = sandboxSettingsSchema.parse({
        rules: [{ id: "iso", label: "Isolated", match: { cwdPrefixes: [workspace] }, isolateLoopback: true }],
      }).rules[0];
      const wrap = buildBwrapWrap({
        bwrapPath: "/usr/bin/bwrap",
        pastaPath: "/usr/bin/pasta",
        rule,
        cwd: workspace,
      });

      const out = execFileSync(
        wrap[0],
        [
          ...wrap.slice(1),
          process.execPath,
          "-e",
          `const net = require("node:net"); const s = net.connect(${address.port}, "127.0.0.1"); s.setTimeout(1500); s.on("connect", () => { console.log("LEAK"); s.destroy(); }); s.on("error", () => { console.log("BLOCKED"); }); s.on("timeout", () => { console.log("BLOCKED"); s.destroy(); });`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(out.trim(), "BLOCKED");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("anchors HOME and providerAuthBinds on the workspace root and remounts / and host HOME read-only", () => {
    const parsed = sandboxSettingsSchema.parse({
      rules: [
        {
          id: "airial-azade",
          label: "Azade",
          match: { cwdPrefixes: ["~/airial/azade"] },
          providerAuthBinds: [
            {
              host: "~/.gemini/antigravity-cli/antigravity-oauth-token",
              sandbox: "~/.gemini/antigravity-cli/antigravity-oauth-token",
              readOnly: false,
            },
          ],
        },
      ],
    });
    const rule = parsed.rules[0];
    assert.equal(
      resolveSandboxRoot(rule, "/home/azade/airial/azade/notes", "/home/azade", (p) => p),
      "/home/azade/airial/azade",
    );

    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      rule,
      cwd: "/home/azade/airial/azade/notes",
      homeDir: "/home/azade",
      xdgRuntimeDir: "/run/user/1000",
      pathExists: (p) => p === "/home/azade/.gemini/antigravity-cli/antigravity-oauth-token",
      resolveRealPath: (p) => p,
    });

    // Workspace root is mounted RW and set as HOME; --chdir lands in the requested subdir
    const homeEnvIdx = wrap.indexOf("HOME");
    assert.ok(homeEnvIdx > 0);
    assert.equal(wrap[homeEnvIdx + 1], "/home/azade/airial/azade");
    const chdirIdx = wrap.indexOf("--chdir");
    assert.equal(wrap[chdirIdx + 1], "/home/azade/airial/azade/notes");

    // Single-file auth bind maps host `~/.gemini/...` into sandbox `$HOME/.gemini/...`
    const tokenHostIdx = wrap.indexOf("/home/azade/.gemini/antigravity-cli/antigravity-oauth-token");
    assert.ok(tokenHostIdx > 0);
    assert.equal(wrap[tokenHostIdx - 1], "--bind");
    assert.equal(wrap[tokenHostIdx + 1], "/home/azade/airial/azade/.gemini/antigravity-cli/antigravity-oauth-token");

    // Both masked host HOME and `/` are remounted read-only
    const remountHomeIdx = wrap.indexOf("--remount-ro");
    assert.ok(remountHomeIdx > 0);
    assert.equal(wrap[remountHomeIdx + 1], "/home/azade");
    assert.equal(wrap[remountHomeIdx + 2], "--remount-ro");
    assert.equal(wrap[remountHomeIdx + 3], "/");
  });

  it("uses workspace as persistent HOME, locks / and host HOME read-only, and isolates host secrets in live bwrap", {
    skip: !canRunBwrap(),
  }, () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "paseo-airial-home-"));
    const workspace = join(fakeHome, "airial", "azade");
    const subdir = join(workspace, "notes");
    try {
      mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
      writeFileSync(join(fakeHome, ".ssh", "id_ed25519"), "HOST_SSH_SECRET");
      mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
      writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "OAUTH_TOKEN_V1");
      mkdirSync(subdir, { recursive: true });

      const rule = sandboxSettingsSchema.parse({
        rules: [
          {
            id: "airial-azade",
            label: "Azade",
            match: { cwdPrefixes: [workspace] },
            providerAuthBinds: [
              {
                host: "~/.gemini/antigravity-cli/antigravity-oauth-token",
                sandbox: "~/.gemini/antigravity-cli/antigravity-oauth-token",
                readOnly: false,
              },
            ],
            isolateLoopback: false,
          },
        ],
      }).rules[0];

      const wrap = buildBwrapWrap({
        bwrapPath: "/usr/bin/bwrap",
        rule,
        cwd: subdir,
        homeDir: fakeHome,
      });

      const run1 = execFileSync(
        wrap[0],
        [
          ...wrap.slice(1),
          "/bin/sh",
          "-c",
          `echo "PERSISTED_OK" > "$HOME/.test-persist" && echo "SANDBOX_ONLY" > "$HOME/.gemini/antigravity-cli/local.txt" && echo "home=$HOME|pwd=$(pwd)|root=$(touch /nope 2>/dev/null && echo RW || echo RO)|parent=$(touch '${fakeHome}/nope' 2>/dev/null && echo RW || echo RO)|tmp=$(touch /tmp/ok 2>/dev/null && echo RW || echo RO)|ssh=$(test -e '${fakeHome}/.ssh/id_ed25519' && echo LEAK || echo HIDDEN)|tok=$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")"`,
        ],
        { encoding: "utf8" },
      );
      assert.match(run1, new RegExp(`home=${workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.match(run1, new RegExp(`pwd=${subdir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.match(run1, /\|root=RO\|parent=RO\|tmp=RW\|ssh=HIDDEN\|tok=OAUTH_TOKEN_V1/);
      // Sandbox write did NOT pollute host ~/.gemini/antigravity-cli/
      assert.equal(existsSync(join(fakeHome, ".gemini", "antigravity-cli", "local.txt")), false);

      // Second independent bwrap run still sees persisted home state inside workspace
      const run2 = execFileSync(
        wrap[0],
        [...wrap.slice(1), "/bin/sh", "-c", 'echo "$(cat "$HOME/.test-persist")|$(cat "$HOME/.gemini/antigravity-cli/local.txt")"'],
        { encoding: "utf8" },
      );
      assert.equal(run2.trim(), "PERSISTED_OK|SANDBOX_ONLY");
      assert.equal(readFileSync(join(workspace, ".test-persist"), "utf8").trim(), "PERSISTED_OK");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
