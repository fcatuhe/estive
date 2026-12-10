import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { buildPaseoOverlay, deepMerge, diffJson, readJsonObject, syncJsonFile } from "./sync.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

describe("deepMerge", () => {
  it("preserves host-only keys while updating shared defaults", () => {
    const host = {
      daemon: {
        listen: "127.0.0.1:6767,100.64.0.10:6767",
        hostnames: ["host.tailnet.ts.net"],
        mcp: { injectIntoAgents: false },
      },
      plugins: {
        "host-monitor": { source: "directory", path: "/local/host-monitor", enabled: true },
      },
    };
    const shared = {
      daemon: {
        mcp: { injectIntoAgents: true },
        browserTools: { enabled: true },
      },
      plugins: {
        estive: { source: "directory", path: "/repo/paseo/plugins/estive", enabled: true },
      },
    };

    const merged = deepMerge(host, shared);
    assert.deepEqual(merged, {
      daemon: {
        listen: "127.0.0.1:6767,100.64.0.10:6767",
        hostnames: ["host.tailnet.ts.net"],
        mcp: { injectIntoAgents: true },
        browserTools: { enabled: true },
      },
      plugins: {
        "host-monitor": { source: "directory", path: "/local/host-monitor", enabled: true },
        estive: { source: "directory", path: "/repo/paseo/plugins/estive", enabled: true },
      },
    });
  });
});

describe("buildPaseoOverlay", () => {
  it("preserves an existing plugins.estive entry (such as a GitHub managed install)", () => {
    const overlay = buildPaseoOverlay(
      { version: 1, pluginsEnabled: true },
      {
        estivePluginPath: "/custom/estive/paseo/plugins/estive",
        existing: {
          plugins: {
            estive: { source: "directory", path: "/home/user/.paseo/plugins/estive/uuid/checkout/paseo/plugins/estive", enabled: true },
          },
        },
      },
    );
    assert.equal(overlay.plugins, undefined);
  });

  it("seeds local estive plugin path only when requested and not yet configured", () => {
    const overlay = buildPaseoOverlay({ version: 1, pluginsEnabled: true }, { estivePluginPath: "/custom/estive/paseo/plugins/estive" });
    assert.deepEqual(overlay.plugins, {
      estive: {
        source: "directory",
        path: "/custom/estive/paseo/plugins/estive",
        enabled: true,
      },
    });
  });

  it("injects tailscale listen and hostnames when requested", () => {
    const overlay = buildPaseoOverlay(
      { version: 1, daemon: { relay: { enabled: false } } },
      {
        tailscale: { ipv4: "100.64.0.42", dnsName: "box.example.ts.net" },
      },
    );
    assert.deepEqual(overlay.daemon, {
      relay: { enabled: false },
      listen: "127.0.0.1:6767,100.64.0.42:6767",
      hostnames: ["box.example.ts.net"],
    });
  });
});

describe("syncJsonFile", () => {
  it("detaches a legacy symlink into a host-local file without touching the old target", () => {
    const dir = mkdtempSync(join(tmpdir(), "estive-config-"));
    try {
      const legacyTarget = join(dir, "legacy-dotfiles.json");
      const targetPath = join(dir, "config.json");
      const legacyContent = JSON.stringify(
        {
          deviceId: "host-uuid",
          theme: "omarchy-system",
          packages: ["git:github.com/fcatuhe/pi-wares"],
        },
        null,
        2,
      );
      writeFileSync(legacyTarget, `${legacyContent}\n`);
      symlinkSync(legacyTarget, targetPath);

      const result = syncJsonFile(targetPath, {
        packages: ["~/fcode/estive"],
        defaultModel: "claude-opus-5-5",
      });

      assert.equal(result.replacedSymlink, true);
      assert.equal(result.wrote, true);
      assert.equal(lstatSync(targetPath).isSymbolicLink(), false);
      assert.equal(lstatSync(targetPath).mode & 0o777, 0o600);

      // Legacy symlink target must remain untouched
      assert.equal(readFileSync(legacyTarget, "utf8"), `${legacyContent}\n`);

      // Merged host file keeps host-only keys and applies shared keys
      assert.deepEqual(readJsonObject(targetPath), {
        deviceId: "host-uuid",
        theme: "omarchy-system",
        packages: ["~/fcode/estive"],
        defaultModel: "claude-opus-5-5",
      });

      // Second run is a clean no-op
      const second = syncJsonFile(targetPath, {
        packages: ["~/fcode/estive"],
        defaultModel: "claude-opus-5-5",
      });
      assert.equal(second.replacedSymlink, false);
      assert.equal(second.changes.length, 0);
      assert.equal(second.wrote, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports accurate diffs on dry run without writing", () => {
    const dir = mkdtempSync(join(tmpdir(), "estive-config-"));
    try {
      const targetPath = join(dir, "settings.json");
      writeFileSync(targetPath, `${JSON.stringify({ defaultModel: "old", theme: "dark" }, null, 2)}\n`);

      const result = syncJsonFile(targetPath, { defaultModel: "new", tuiMode: "fullscreen" }, { dryRun: true });
      assert.equal(result.wrote, false);
      assert.deepEqual(result.changes, [
        { path: "defaultModel", status: "changed" },
        { path: "tuiMode", status: "added" },
      ]);
      assert.equal(readJsonObject(targetPath).defaultModel, "old");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tracked config files have no host-specific leaks", () => {
  it("keeps config/paseo/config.json free of IPs, tailnet hostnames, and home paths", () => {
    const raw = readFileSync(join(REPO_ROOT, "config", "paseo", "config.json"), "utf8");
    const parsed = JSON.parse(raw) as { daemon?: Record<string, unknown>; plugins?: unknown };

    assert.equal(parsed.daemon?.listen, undefined);
    assert.equal(parsed.daemon?.hostnames, undefined);
    assert.equal(parsed.plugins, undefined);
    assert.doesNotMatch(raw, /\b100\.\d+\.\d+\.\d+\b/);
    assert.doesNotMatch(raw, /\.ts\.net\b/);
    assert.doesNotMatch(raw, /\/(?:home|Users)\//);
  });

  it("keeps config/pi/settings.json free of machine state", () => {
    const raw = readFileSync(join(REPO_ROOT, "config", "pi", "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    assert.equal(parsed.deviceId, undefined);
    assert.equal(parsed.lastChangelogVersion, undefined);
    assert.doesNotMatch(raw, /\/(?:home|Users)\//);
  });
});

describe("diffJson", () => {
  it("ignores keys present only in current host config", () => {
    const changes = diffJson({ hostOnly: true, shared: "a" }, { hostOnly: true, shared: "a" });
    assert.deepEqual(changes, []);
  });
});
