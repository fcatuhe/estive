import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  SANDBOX_METADATA_KEY,
  buildBwrapWrap,
  isExecutable,
  isPathWithin,
  matchSandboxRule,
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
        "--no-pidns",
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

  it("checks path boundaries strictly", () => {
    assert.equal(isPathWithin("/home/azade/Work/huttix", "~/Work/huttix", "/home/azade"), true);
    assert.equal(isPathWithin("/home/azade/Work/huttix/notes", "~/Work/huttix", "/home/azade"), true);
    assert.equal(isPathWithin("/home/azade/Work/huttix-evil", "~/Work/huttix", "/home/azade"), false);
  });

  it("matches rules by workspaceId, cwd prefix, metadataKey, and forced metadata", () => {
    assert.equal(matchSandboxRule(baseSettings, { workspaceId: "wks_huttix" }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { cwd: "/home/azade/Work/huttix/sub" }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { metadata: { huttix: true } }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { metadata: { [SANDBOX_METADATA_KEY]: "huttix" } }, "/home/azade")?.id, "huttix");
    assert.equal(matchSandboxRule(baseSettings, { cwd: "/home/azade/Projects/other" }, "/home/azade"), null);
  });

  it("builds a complete bwrap launch wrap with tmpfs HOME, unset env, and auth binds", () => {
    const rule = baseSettings.rules[0];
    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      rule: { ...rule, unshareNet: true },
      cwd: "/home/azade/Work/huttix",
      homeDir: "/home/azade",
      xdgRuntimeDir: "/run/user/1000",
      pathExists: (p) =>
        p === "/usr" || p === "/lib" || p === "/etc" || p === "/home/azade/.huttix-pi-auth" || p === "/home/azade/.local/share/mise",
    });

    assert.equal(wrap[0], "/usr/bin/bwrap");
    assert.ok(wrap.includes("--new-session"));
    assert.ok(wrap.includes("--unshare-net"));
    assert.ok(wrap.includes("--tmpfs"));
    assert.ok(wrap.includes("/home/azade"));
    assert.ok(wrap.includes("/run/user/1000"));
    assert.ok(wrap.includes("DBUS_SESSION_BUS_ADDRESS"));
    assert.ok(wrap.includes("BW_SESSION"));
    assert.equal(wrap[wrap.length - 1], "--");

    const ptyWrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      rule,
      cwd: "/home/azade/Work/huttix",
      homeDir: "/home/azade",
      newSession: false,
      pathExists: () => false,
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

  it("executes a real bwrap sandbox hiding host HOME while exposing workspace", { skip: !canRunBwrap() }, () => {
    const workspace = mkdtempSync(join(tmpdir(), "paseo-sandbox-test-"));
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
          'cat hello.txt && echo "|ssh=$(test -e "$HOME/.ssh" && echo LEAK || echo HIDDEN)|dbus=${DBUS_SESSION_BUS_ADDRESS:-UNSET}|resolv=$(test -r /etc/resolv.conf && echo OK || echo BROKEN)"',
        ],
        {
          encoding: "utf8",
          env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
        },
      );
      assert.match(out, /huttix-ok/);
      assert.match(out, /\|ssh=HIDDEN\|dbus=UNSET\|resolv=OK/);
      assert.equal(existsSync(join(workspace, "hello.txt")), true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("supports extraEnv, secretServiceAllowlist validation, and filtered D-Bus proxy mount", () => {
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
          extraEnv: { HTTP_PROXY: "http://127.0.0.1:8888" },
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
    });

    assert.ok(wrap.includes("/run/user/1000/paseo-agent-sandbox/rule-abc/sock"));
    assert.ok(wrap.includes("/run/user/1000/paseo-sandbox-secrets"));
    assert.ok(wrap.includes("unix:path=/run/user/1000/paseo-sandbox-secrets/bus"));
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

# 5. LockService must be denied
lock_blocked = False
try:
    svc.LockService()
except dbus.DBusException:
    lock_blocked = True

print(json.dumps({
    "items": items,
    "bwCount": len(bw_u) + len(bw_l),
    "guessBlocked": guess_blocked,
    "createBlocked": create_blocked,
    "lockBlocked": lock_blocked,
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
        lockBlocked: boolean;
      };

      for (const item of report.items) {
        assert.equal(item.attrs.service, "gemini");
        assert.equal(item.attrs.username, "antigravity");
      }
      assert.equal(report.bwCount, 0);
      assert.equal(report.guessBlocked, true);
      assert.equal(report.createBlocked, true);
      assert.equal(report.lockBlocked, true);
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
      resolveRealPath: () => "/run/systemd/resolve/stub-resolv.conf",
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
});
