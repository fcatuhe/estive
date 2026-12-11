import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  HttpAuthProxyManager,
  isForbiddenHostname,
  isForbiddenUpstreamAddress,
  matchesAllowedPath,
} from "../server/agent-airial/http-proxy.ts";
import {
  AIRIAL_METADATA_KEY,
  LEGACY_SANDBOX_METADATA_KEY,
  assertSafeAirialCwd,
  buildBwrapWrap,
  filterAirialMcpServers,
  isExecutable,
  isPathWithin,
  matchAirialRule,
  mcpServersUseLoopbackPort,
  resolveAirialRoot,
  resolveAirialRuntimeDir,
  stripPaseoMcp,
} from "../server/agent-airial/airial.ts";
import { SecretProxyManager } from "../server/agent-airial/secret-proxy.ts";
import { SshAgentManager } from "../server/agent-airial/ssh-agent.ts";
import {
  AIRIAL_PLACEHOLDER_TOKEN,
  airialSettingsSchema,
  resolveAirialRule,
  resolveHttpAuthRules,
} from "../shared/agent-airial/settings.ts";

const execFileAsync = promisify(execFile);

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

describe("agent-airial", () => {
  const baseSettings = airialSettingsSchema.parse({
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
        },
        providerAuthBinds: [{ host: "~/.huttix-pi-auth", target: "~/.pi" }],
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
    assert.throws(() => assertSafeAirialCwd("/", "/home/azade", (p) => p), /root directory/);
    assert.throws(() => assertSafeAirialCwd("/home/azade", "/home/azade", (p) => p), /host home/);
    assert.throws(() => assertSafeAirialCwd("/home", "/home/azade", (p) => p), /host home/);
    assert.throws(() => assertSafeAirialCwd("/home/azade/.ssh", "/home/azade", (p) => p), /sensitive host path/);
    assert.throws(() => assertSafeAirialCwd("/home/azade/.paseo", "/home/azade", (p) => p), /sensitive host path/);
    assert.throws(() => assertSafeAirialCwd("/etc", "/home/azade", (p) => p), /sensitive system directory/);
    assert.throws(() => assertSafeAirialCwd("/home/azade/Projects/escape", "/home/azade", fakeReal), /host home/);
    assert.doesNotThrow(() => assertSafeAirialCwd("/home/azade/Work/huttix", "/home/azade", (p) => p));
  });

  it("matches rules by workspaceId, cwd prefix, and forced metadata without metadata downgrade", () => {
    const multiSettings = airialSettingsSchema.parse({
      rules: [
        baseSettings.rules[0],
        {
          id: "relaxed",
          match: { cwdPrefixes: ["~/Scratch"] },
        },
      ],
    });
    assert.equal(matchAirialRule(baseSettings, { workspaceId: "wks_huttix" }, "/home/azade")?.id, "huttix");
    assert.equal(matchAirialRule(baseSettings, { cwd: "/home/azade/Work/huttix/sub" }, "/home/azade")?.id, "huttix");
    assert.equal(matchAirialRule(baseSettings, { metadata: { [AIRIAL_METADATA_KEY]: "huttix" } }, "/home/azade")?.id, "huttix");
    assert.equal(matchAirialRule(baseSettings, { metadata: { [LEGACY_SANDBOX_METADATA_KEY]: "huttix" } }, "/home/azade")?.id, "huttix");
    assert.equal(matchAirialRule(baseSettings, { cwd: "/home/azade/Projects/other" }, "/home/azade"), null);
    // Crafted metadata pointing to "relaxed" cannot downgrade a workspace matched by cwd rule "huttix"
    assert.equal(
      matchAirialRule(multiSettings, { cwd: "/home/azade/Work/huttix", metadata: { [AIRIAL_METADATA_KEY]: "relaxed" } }, "/home/azade")?.id,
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
    const workspace = mkdtempSync(join(tmpdir(), "airial-test-"));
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
      airialSettingsSchema.parse({
        rules: [{ id: "bad", label: "Bad", match: {}, secretServiceAllowlist: [{}] }],
      }),
    );

    const parsed = airialSettingsSchema.parse({
      rules: [
        {
          id: "agy",
          label: "Antigravity",
          match: { cwdPrefixes: ["~/AirialTest"] },
          extraEnv: { HTTP_PROXY: "http://127.0.0.1:8888", DBUS_SESSION_BUS_ADDRESS: "unix:path=/evil" },
          secretServiceAllowlist: [{ service: "gemini", username: "antigravity" }],
        },
      ],
    });
    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      rule: parsed.rules[0],
      cwd: "/home/azade/AirialTest",
      homeDir: "/home/azade",
      xdgRuntimeDir: "/run/user/1000",
      secretProxySocketDir: "/run/user/1000/agent-airial/secrets/rule-abc/sock",
      pathExists: () => false,
      resolveRealPath: (p) => p,
    });

    const proxyIdx = wrap.indexOf("/run/user/1000/agent-airial/secrets/rule-abc/sock");
    assert.ok(proxyIdx > 0);
    assert.equal(wrap[proxyIdx - 1], "--ro-bind");
    assert.ok(wrap.includes("/run/user/1000/airial-secrets"));
    // Proxy DBUS_SESSION_BUS_ADDRESS must come AFTER extraEnv so extraEnv cannot override it
    const evilIdx = wrap.indexOf("unix:path=/evil");
    const proxyBusIdx = wrap.indexOf("unix:path=/run/user/1000/airial-secrets/bus");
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
        resolveAirialRule(
          airialSettingsSchema.parse({
            rules: [{ id: "test-rule", match: {}, secretServiceAllowlist: [{ service: "other" }] }],
          }).rules[0],
        ),
      ]);
      assert.equal(manager.activeCount(), 0);
    } finally {
      manager.stopAll();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("wraps bwrap inside pasta with upstream resolv.conf when isolateLoopback is enabled", () => {
    const parsed = airialSettingsSchema.parse({
      rules: [{ id: "iso", label: "Isolated", match: { cwdPrefixes: ["~/AirialTest"] }, isolateLoopback: true }],
    });
    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      pastaPath: "/usr/bin/pasta",
      rule: parsed.rules[0],
      cwd: "/home/azade/AirialTest",
      homeDir: "/home/azade",
      hostUid: 1000,
      hostGid: 1000,
      pathExists: (p) =>
        p === "/etc/resolv.conf" || p === "/run/systemd/resolve/stub-resolv.conf" || p === "/run/systemd/resolve/resolv.conf",
      resolveRealPath: (p) => (p === "/etc/resolv.conf" ? "/run/systemd/resolve/stub-resolv.conf" : p),
    });

    assert.equal(wrap[0], "/usr/bin/pasta");
    assert.ok(wrap.includes("--no-map-gw"));
    assert.ok(wrap.includes("--map-host-loopback"));
    assert.ok(wrap.includes("/usr/bin/bwrap"));
    const userIdx = wrap.indexOf("--unshare-user");
    assert.ok(userIdx > 0);
    assert.deepEqual(wrap.slice(userIdx, userIdx + 5), ["--unshare-user", "--uid", "1000", "--gid", "1000"]);
    const roIdx = wrap.indexOf("/run/systemd/resolve/resolv.conf");
    assert.ok(roIdx > 0);
    assert.equal(wrap[roIdx + 1], "/run/systemd/resolve/stub-resolv.conf");
  });

  it("blocks access to host 127.0.0.1 listeners inside pasta + bwrap", { skip: !canRunPasta() }, async () => {
    const workspace = mkdtempSync(join(tmpdir(), "airial-pasta-"));
    const server = createServer((socket) => {
      socket.end("HOST_LOOPBACK_LEAK");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    try {
      const rule = airialSettingsSchema.parse({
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
          `const net = require("node:net"); const uid = process.getuid(); const s = net.connect(${address.port}, "127.0.0.1"); s.setTimeout(1500); s.on("connect", () => { console.log("LEAK:" + uid); s.destroy(); }); s.on("error", () => { console.log("BLOCKED:" + uid); }); s.on("timeout", () => { console.log("BLOCKED:" + uid); s.destroy(); });`,
        ],
        { encoding: "utf8" },
      );
      const expectedUid = process.getuid ? process.getuid() : 0;
      assert.equal(out.trim(), `BLOCKED:${expectedUid}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("anchors HOME and providerAuthBinds (including string shorthand) on the workspace root and remounts / and host HOME read-only", () => {
    const parsed = airialSettingsSchema.parse({
      rules: [
        {
          id: "airial-azade",
          match: { cwdPrefixes: ["~/airial/azade"] },
          providerAuthBinds: ["~/.gemini/antigravity-cli/antigravity-oauth-token"],
        },
      ],
    });
    // Minimal stored config stays minimal without hydrating default noise
    assert.deepEqual(Object.keys(parsed), ["rules"]);
    assert.deepEqual(Object.keys(parsed.rules[0]), ["id", "match", "providerAuthBinds"]);
    const rule = parsed.rules[0];
    assert.equal(
      resolveAirialRoot(rule, "/home/azade/airial/azade/notes", "/home/azade", (p) => p),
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

      const rule = airialSettingsSchema.parse({
        rules: [
          {
            id: "airial-azade",
            label: "Azade",
            match: { cwdPrefixes: [workspace] },
            providerAuthBinds: [
              {
                host: "~/.gemini/antigravity-cli/antigravity-oauth-token",
                target: "~/.gemini/antigravity-cli/antigravity-oauth-token",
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

  it("expands GitHub preset, validates path prefixes against traversal, and blocks loopback/metadata destinations", () => {
    const parsed = airialSettingsSchema.parse({
      rules: [
        {
          id: "airial-huttix",
          match: { cwdPrefixes: ["~/airial/huttix"] },
          ssh: [
            { host: "github-hutnews", hostName: "github.com", user: "git", key: "~/.ssh/hutnews_deploy_ed25519" },
            { host: "141.94.246.168", user: "debian", key: "~/.ssh/vps_alibi_ed25519" },
          ],
          http: [
            {
              preset: "github",
              secret: { file: "~/.paseo/secrets/huttix-github-pat" },
              allowedRepos: ["boris-en-mer/hutmail", "boris-en-mer/hutnews"],
            },
          ],
        },
      ],
    });

    const rule = resolveAirialRule(parsed.rules[0]);
    assert.equal(rule.ssh.length, 2);
    const resolvedHttp = resolveHttpAuthRules(rule.http);
    assert.equal(resolvedHttp.placeholderEnvVars.GH_TOKEN, AIRIAL_PLACEHOLDER_TOKEN);
    assert.equal(resolvedHttp.targets.length, 2);
    assert.deepEqual(resolvedHttp.targets[0].hosts, ["api.github.com", "uploads.github.com"]);
    assert.equal(resolvedHttp.targets[0].authScheme, "header");
    assert.deepEqual(resolvedHttp.targets[1].hosts, ["github.com"]);
    assert.equal(resolvedHttp.targets[1].authScheme, "basic");

    // Path allowlist + traversal rejection
    assert.equal(
      matchesAllowedPath("/boris-en-mer/hutmail/info/refs?service=git-upload-pack", resolvedHttp.targets[1].allowedPathPrefixes),
      true,
    );
    assert.equal(matchesAllowedPath("/boris-en-mer/hutmail.git/git-receive-pack", resolvedHttp.targets[1].allowedPathPrefixes), true);
    assert.equal(matchesAllowedPath("/other-owner/secret/info/refs", resolvedHttp.targets[1].allowedPathPrefixes), false);
    assert.equal(matchesAllowedPath("/boris-en-mer/hutmail/../../other/secret", resolvedHttp.targets[1].allowedPathPrefixes), false);
    assert.equal(
      matchesAllowedPath("/boris-en-mer/hutmail/%2e%2e/%2e%2e/other/secret", resolvedHttp.targets[1].allowedPathPrefixes),
      false,
    );

    // Loopback / link-local SSRF guards
    assert.equal(isForbiddenHostname("localhost"), true);
    assert.equal(isForbiddenHostname("sub.localhost"), true);
    assert.equal(isForbiddenHostname("127.0.0.1"), true);
    assert.equal(isForbiddenHostname("169.254.169.254"), true);
    assert.equal(isForbiddenHostname("api.github.com"), false);
    assert.equal(isForbiddenUpstreamAddress("::1"), true);
    assert.equal(isForbiddenUpstreamAddress("::ffff:127.0.0.1"), true);
    assert.equal(isForbiddenUpstreamAddress("140.82.121.4"), false);
  });

  it("runs a blind read-only SSH agent and auto-wrapper inside live bwrap without exposing the private key", {
    skip: !canRunBwrap() || !isExecutable("/usr/bin/ssh-agent") || !isExecutable("/usr/bin/ssh-keygen"),
  }, async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "paseo-ssh-home-"));
    const runtimeBase = mkdtempSync(join(tmpdir(), "paseo-ssh-rt-"));
    const workspace = join(fakeHome, "airial", "huttix");
    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const keyPath = join(fakeHome, ".ssh", "test_blind_ed25519");
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", "huttix-blind-test", "-f", keyPath], { stdio: "ignore" });

    const manager = new SshAgentManager(runtimeBase, fakeHome);
    try {
      const rule = resolveAirialRule(
        airialSettingsSchema.parse({
          rules: [
            {
              id: "ssh-test",
              match: { cwdPrefixes: [workspace] },
              ssh: [{ host: "github-test", hostName: "github.com", user: "git", key: "~/.ssh/test_blind_ed25519" }],
              isolateLoopback: false,
            },
          ],
        }).rules[0],
      );

      const airialMountDir = resolveAirialRuntimeDir(null, workspace, "ssh");
      const sshRuntime = await manager.ensureMount(rule.id, rule.ssh, workspace, airialMountDir);
      assert.equal(manager.activeCount(), 1);
      assert.ok(sshRuntime.airialAuthSock);

      const wrap = buildBwrapWrap({
        bwrapPath: "/usr/bin/bwrap",
        rule,
        cwd: workspace,
        homeDir: fakeHome,
        xdgRuntimeDir: null,
        sshRuntime,
      });

      const { stdout } = await execFileAsync(
        wrap[0],
        [
          ...wrap.slice(1),
          "/bin/sh",
          "-c",
          `
            set -e
            SSH_BIN=$(which ssh)
            LIST_BEFORE=$(ssh-add -L)
            DEL_STATUS=OK
            if ssh-add -D >/dev/null 2>&1; then DEL_STATUS=DELETED; else DEL_STATUS=BLOCKED; fi
            LIST_AFTER=$(ssh-add -L)
            PRIV_LEAK=HIDDEN
            if test -e "${keyPath}" || find "$HOME" -name "*test_blind*" | grep -v "\\.pub$" | grep -q .; then PRIV_LEAK=LEAK; fi
            RESOLVED=$(ssh -G github-test | grep -E "^(hostname|user|identitiesonly|identityfile) " | tr "\\n" ";")
            printf "bin=%s|del=%s|leak=%s|before=%s|after=%s|cfg=%s\\n" "$SSH_BIN" "$DEL_STATUS" "$PRIV_LEAK" "$LIST_BEFORE" "$LIST_AFTER" "$RESOLVED"
          `,
        ],
        { encoding: "utf8" },
      );

      assert.match(stdout, /bin=.*\.airial-ssh\/bin\/ssh/);
      assert.match(stdout, /\|del=BLOCKED\|leak=HIDDEN\|/);
      assert.match(stdout, /huttix-blind-test/);
      assert.match(stdout, /hostname github\.com;/);
      assert.match(stdout, /user git;/);
      assert.match(stdout, /identityfile .*test_blind_ed25519\.pub;/);
      assert.match(stdout, /identitiesonly yes;/);

      // Reconcile evicts the agent when the rule is removed
      manager.reconcile([]);
      assert.equal(manager.activeCount(), 0);
    } finally {
      manager.stopAll();
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(runtimeBase, { recursive: true, force: true });
    }
  });

  it("injects blind HTTPS credentials selectively via pasta -T without leaking secrets or host loopback", {
    skip: !canRunPasta() || !isExecutable("/usr/bin/openssl"),
  }, async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "paseo-http-home-"));
    const runtimeBase = mkdtempSync(join(tmpdir(), "paseo-http-rt-"));
    const workspace = join(fakeHome, "airial", "huttix");
    mkdirSync(join(fakeHome, ".paseo", "secrets"), { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const secretFile = join(fakeHome, ".paseo", "secrets", "test-pat");
    writeFileSync(secretFile, "SUPER_SECRET_PAT_VALUE\n", { mode: 0o600 });

    // Mint a self-signed cert for our local test HTTPS upstream on 127.0.0.1
    const upKeyPath = join(runtimeBase, "up.key");
    const upCertPath = join(runtimeBase, "up.crt");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        upKeyPath,
        "-out",
        upCertPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );

    const upCertPem = readFileSync(upCertPath, "utf8");
    const upstreamServer = https.createServer({ key: readFileSync(upKeyPath, "utf8"), cert: upCertPem }, (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url: req.url, auth: req.headers.authorization ?? null }));
    });
    const forbiddenHostServer = createServer((sock) => sock.end("HOST_LOOPBACK_LEAK"));

    await Promise.all([
      new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => forbiddenHostServer.listen(0, "127.0.0.1", () => r())),
    ]);

    const upAddr = upstreamServer.address();
    const otherAddr = forbiddenHostServer.address();
    assert.ok(upAddr && typeof upAddr === "object");
    assert.ok(otherAddr && typeof otherAddr === "object");

    const proxyManager = new HttpAuthProxyManager({
      baseDir: runtimeBase,
      homeDir: fakeHome,
      allowLoopbackUpstream: true,
      upstreamCa: upCertPem,
    });
    const strictProxyManager = new HttpAuthProxyManager({
      baseDir: join(runtimeBase, "strict"),
      homeDir: fakeHome,
      allowLoopbackUpstream: false,
    });

    try {
      const rule = resolveAirialRule(
        airialSettingsSchema.parse({
          rules: [
            {
              id: "http-test",
              match: { cwdPrefixes: [workspace] },
              http: [
                {
                  hosts: ["127.0.0.1"],
                  header: "Authorization",
                  prefix: "Bearer ",
                  allowedPathPrefixes: ["/allowed"],
                  placeholderEnv: "GH_TOKEN",
                  secret: { file: "~/.paseo/secrets/test-pat" },
                },
              ],
              isolateLoopback: true,
            },
          ],
        }).rules[0],
      );

      const airialCertDir = resolveAirialRuntimeDir(null, workspace, "certs");
      const httpProxy = await proxyManager.ensureProxy(rule.id, rule.http, airialCertDir);
      assert.equal(proxyManager.activeCount(), 1);

      const wrap = buildBwrapWrap({
        bwrapPath: "/usr/bin/bwrap",
        pastaPath: "/usr/bin/pasta",
        rule,
        cwd: workspace,
        homeDir: fakeHome,
        xdgRuntimeDir: null,
        httpProxy,
      });

      const { stdout } = await execFileAsync(
        wrap[0],
        [
          ...wrap.slice(1),
          "/bin/sh",
          "-c",
          `
            set -e
            ALLOWED=$(NO_PROXY="" no_proxy="" curl -sS --max-time 5 -H "Authorization: Bearer $GH_TOKEN" "https://127.0.0.1:${upAddr.port}/allowed/repo")
            DENIED=$(NO_PROXY="" no_proxy="" curl -sS --max-time 5 -H "Authorization: Bearer $GH_TOKEN" "https://127.0.0.1:${upAddr.port}/other/repo")
            SECRET_FILE_LEAK=$(test -e "${secretFile}" && echo LEAK || echo HIDDEN)
            OTHER_PORT=$(${process.execPath} -e 'const net=require("node:net");const s=net.connect(${otherAddr.port},"127.0.0.1");s.setTimeout(1000);s.on("connect",()=>{console.log("LEAK");s.destroy();});s.on("error",()=>console.log("BLOCKED"));s.on("timeout",()=>{console.log("BLOCKED");s.destroy();});')
            printf "env=%s|file=%s|other=%s|allowed=%s|denied=%s\\n" "$GH_TOKEN" "$SECRET_FILE_LEAK" "$OTHER_PORT" "$ALLOWED" "$DENIED"
          `,
        ],
        { encoding: "utf8" },
      );

      assert.match(stdout, new RegExp(`^env=${AIRIAL_PLACEHOLDER_TOKEN}\\|file=HIDDEN\\|other=BLOCKED\\|`));
      assert.match(stdout, /"url":"\/allowed\/repo","auth":"Bearer SUPER_SECRET_PAT_VALUE"/);
      assert.match(stdout, /"url":"\/other\/repo","auth":null/);

      // Also verify default allowLoopbackUpstream=false rejects CONNECT to 127.0.0.1
      const strictProxy = await strictProxyManager.ensureProxy(
        "strict",
        [{ hosts: ["api.github.com"], secret: { file: "~/.paseo/secrets/test-pat" } }],
        airialCertDir,
      );
      const connectStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: strictProxy.port,
          method: "CONNECT",
          path: `127.0.0.1:${otherAddr.port}`,
        });
        req.on("connect", (res, sock) => {
          sock.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(connectStatus, 403);
    } finally {
      proxyManager.stopAll();
      strictProxyManager.stopAll();
      await Promise.all([
        new Promise<void>((r) => upstreamServer.close(() => r())),
        new Promise<void>((r) => forbiddenHostServer.close(() => r())),
      ]);
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(runtimeBase, { recursive: true, force: true });
    }
  });

  it("filters Airial MCP servers fail-closed by allowlist and tunnels only needed loopback proxy ports via pasta -T", () => {
    const allServers = {
      paseo: { type: "http", url: "http://127.0.0.1:6767/mcp" },
      linear: { type: "http", url: "http://127.0.0.1:41234/mcp/linear" },
      notion: { type: "http", url: "http://127.0.0.1:41234/mcp/notion" },
      docs: { type: "http", url: "https://docs.example.com/mcp" },
    };

    // Fail-closed by default: empty allowedMcpServers strips every server.
    assert.deepEqual(filterAirialMcpServers(allServers, { allowedMcpServers: [] }), {});

    // Explicit allowlist exposes only checked servers and never exposes paseo unless allowPaseoMcp is true.
    const onlyLinear = filterAirialMcpServers(allServers, { allowedMcpServers: ["linear", "paseo"], allowPaseoMcp: false });
    assert.deepEqual(Object.keys(onlyLinear), ["linear"]);
    assert.equal(mcpServersUseLoopbackPort(onlyLinear, 41234), true);
    assert.equal(mcpServersUseLoopbackPort(onlyLinear, 9999), false);

    // Open remote server does not require tunneling the loopback MCP proxy port.
    const onlyDocs = filterAirialMcpServers(allServers, { allowedMcpServers: ["docs"] });
    assert.deepEqual(Object.keys(onlyDocs), ["docs"]);
    assert.equal(mcpServersUseLoopbackPort(onlyDocs, 41234), false);

    // allowPaseoMcp: true keeps paseo alongside checked servers.
    const withPaseo = filterAirialMcpServers(allServers, { allowedMcpServers: ["docs"], allowPaseoMcp: true });
    assert.deepEqual(Object.keys(withPaseo).sort(), ["docs", "paseo"]);

    // buildBwrapWrap combines httpProxy.port and extraLoopbackTcpPorts into pasta -T.
    const rule = airialSettingsSchema.parse({
      rules: [{ id: "azade", match: { cwdPrefixes: ["~/AirialTest"] }, allowedMcpServers: ["linear"] }],
    }).rules[0];
    const wrap = buildBwrapWrap({
      bwrapPath: "/usr/bin/bwrap",
      pastaPath: "/usr/bin/pasta",
      rule,
      cwd: "/home/azade/AirialTest",
      homeDir: "/home/azade",
      httpProxy: {
        port: 31280,
        proxyUrl: "http://127.0.0.1:31280",
        hostCertDir: "/tmp/certs",
        airialCertDir: "/home/azade/AirialTest/.airial-certs",
        airialCaCertPath: "/home/azade/AirialTest/.airial-certs/ca.pem",
        airialCaBundlePath: "/home/azade/AirialTest/.airial-certs/ca-bundle.pem",
        placeholderEnvVars: {},
      },
      extraLoopbackTcpPorts: [41234],
      pathExists: () => false,
    });
    const tIdx = wrap.indexOf("-T");
    assert.ok(tIdx > 0);
    assert.equal(wrap[tIdx + 1], "31280,41234");
  });
});
