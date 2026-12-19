import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { base64ToBytes, bytesToBase64 } from "../client/remote-screen/base64.ts";
import { buildRemoteScreenViewerHtml } from "../client/remote-screen/viewer-html.ts";
import { buildRemoteBrowserPrompt, registerRemoteScreenServer } from "../server/remote-screen/index.ts";
import { createRemoteScreenManager } from "../server/remote-screen/manager.ts";
import {
  concatUint8Arrays,
  decodeSessionBytes,
  encodeSessionBytes,
  normalizeDisplay,
  type RemoteScreenControlEvent,
} from "../shared/remote-screen/contracts.ts";

test("binary session framing round-trips arbitrary payloads and rejects malformed frames", () => {
  const payload = new Uint8Array([0x52, 0x46, 0x42, 0x20, 0x30, 0x30, 0x33, 0x0a, 0x00, 0xff]);
  const frame = encodeSessionBytes("rs_test_123", payload);
  const decoded = decodeSessionBytes(frame);
  assert.ok(decoded);
  assert.equal(decoded.sessionId, "rs_test_123");
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));

  assert.equal(decodeSessionBytes(new Uint8Array([0])), null);
  assert.equal(decodeSessionBytes(new Uint8Array([5, 65, 66])), null);
  assert.throws(() => encodeSessionBytes("bad id!", payload));
  assert.throws(() => normalizeDisplay(":99; rm -rf /"));
  assert.equal(normalizeDisplay(":99"), ":99");
});

test("base64 helpers and concatUint8Arrays round-trip binary RFB buffers across chunk sizes", () => {
  for (const len of [0, 1, 2, 3, 4, 17, 255, 1024]) {
    const src = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) src[i] = (i * 37 + 13) & 255;
    const encoded = bytesToBase64(src);
    assert.equal(encoded, Buffer.from(src).toString("base64"));
    const decoded = base64ToBytes(encoded);
    assert.deepEqual(Array.from(decoded), Array.from(src));
  }

  const merged = concatUint8Arrays([new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])]);
  assert.deepEqual(Array.from(merged), [1, 2, 3, 4, 5, 6]);
});

test("viewer HTML bundles noVNC RFB inline with sanitized background and zero external links", () => {
  const html = buildRemoteScreenViewerHtml("#121316");
  assert.match(html, /globalThis\.__ESTIVE_NOVNC_RFB__/);
  assert.match(html, /background: #121316/);
  assert.match(html, /releaseRemoteModifiers\(\)/);
  assert.doesNotMatch(html, /https?:\/\/cdn/i);

  const fallback = buildRemoteScreenViewerHtml("red; } body { display:none");
  assert.match(fallback, /background: #0d1117/);
});

test("RemoteScreenManager streams bidirectional RFB bytes over Unix socket and stops x11vnc when idle", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "estive-remote-screen-test-"));
  const x11Dir = path.join(root, "x11");
  const runtimeDir = path.join(root, "run");
  let fakeVncServer: net.Server | null = null;
  let spawnedVncChild: ChildProcess | null = null;
  const serverReceived: Buffer[] = [];

  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(x11Dir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(path.join(x11Dir, "X99"), "");

    const manager = createRemoteScreenManager({
      platform: "linux",
      homeDir: root,
      runtimeDir,
      x11SocketDir: x11Dir,
      idleStopMs: 120,
      findBinary: (name) => (name === "x11vnc" || name === "Xvfb" || name === "brave-origin" ? `/usr/bin/${name}` : null),
      isBrowserRunning: async () => true,
      spawnProcess: ((_cmd: string, args?: readonly string[]) => {
        const sockIdx = (args ?? []).indexOf("-unixsock");
        assert.ok(sockIdx >= 0 && args?.[sockIdx + 1], "x11vnc should be launched with -unixsock");
        const sockPath = args[sockIdx + 1];

        fakeVncServer = net.createServer((client) => {
          client.on("error", () => {});
          client.write(Buffer.from("RFB 003.008\n"));
          client.on("data", (chunk) => {
            serverReceived.push(chunk);
            client.write(Buffer.concat([Buffer.from("ACK:"), chunk]));
          });
        });
        fakeVncServer.listen(sockPath);

        spawnedVncChild = spawn("sleep", ["30"]);
        return spawnedVncChild;
      }) as typeof spawn,
    });

    const status = await manager.getStatus(":99");
    assert.equal(status.supported, true);
    assert.equal(status.displayRunning, true);
    assert.equal(status.x11vncAvailable, true);
    assert.equal(status.browserBinary, "/usr/bin/brave-origin");
    assert.equal(status.browserRunning, true);

    const events: Array<Uint8Array | RemoteScreenControlEvent> = [];
    const abort = new AbortController();
    const cleanup = await manager.attachSession(
      { sessionId: "sess_1", display: ":99" },
      async (ev) => {
        events.push(ev);
      },
      abort.signal,
    );

    // Wait for RFB greeting frame to arrive over subscription.
    const waitForBytes = async (predicate: () => boolean) => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("Timed out waiting for VNC bytes");
    };

    const collectedBytes = () => Buffer.concat(events.filter((e): e is Uint8Array => e instanceof Uint8Array).map((b) => Buffer.from(b)));

    await waitForBytes(() => collectedBytes().toString("utf8").includes("RFB 003.008\n"));

    assert.equal(manager.sendBytes("sess_1", new Uint8Array(Buffer.from("RFB 003.008\n"))), true);
    assert.equal(manager.sendBytes("unknown", new Uint8Array([1, 2, 3])), false);

    await waitForBytes(() => collectedBytes().toString("utf8").includes("ACK:RFB 003.008\n"));
    assert.equal(Buffer.concat(serverReceived).toString("utf8"), "RFB 003.008\n");

    cleanup();
    // Idle grace timer should stop the spawned x11vnc process once no viewers remain.
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(spawnedVncChild);
    assert.ok(spawnedVncChild.killed || spawnedVncChild.exitCode !== null);

    manager.dispose();
  } finally {
    fakeVncServer?.close();
    if (spawnedVncChild && spawnedVncChild.exitCode === null) {
      spawnedVncChild.kill("SIGKILL");
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("RemoteScreenManager reports unsupported on non-Linux hosts", async () => {
  const manager = createRemoteScreenManager({ platform: "darwin" });
  const status = await manager.getStatus(":99");
  assert.equal(status.supported, false);
  assert.equal(status.displayRunning, false);
  const res = await manager.ensureDisplay(":99");
  assert.equal(res.ok, false);
  manager.dispose();
});

test("registerRemoteScreenServer injects remote_browser instructions on agent.open.before only when enabled and display is up", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "estive-remote-screen-hook-"));
  const x11Dir = path.join(root, "x11");
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(x11Dir, { recursive: true });
    writeFileSync(path.join(x11Dir, "X99"), "");

    type HookFn = (payload: { request: Record<string, unknown> }) => Promise<Record<string, unknown> | undefined>;
    let hook: HookFn | null = null;
    const fakeServer = {
      handle: () => {},
      addHook: (name: string, fn: HookFn) => {
        if (name === "agent.open.before") hook = fn;
        return () => {
          hook = null;
        };
      },
    };

    const feature = registerRemoteScreenServer(fakeServer as never, Promise.resolve(true), {
      platform: "linux",
      x11SocketDir: x11Dir,
      findBinary: () => null,
      isBrowserRunning: async () => true,
    });

    assert.ok(hook);
    const runHook = hook as HookFn;

    // Disabled by default -> no prompt injected.
    const beforeStart = await runHook({ request: { cwd: "/tmp", capabilities: { appendSystemPrompt: true } } });
    assert.equal(beforeStart, undefined);

    // Enable -> injects <remote_browser> instructions for interactive sessions.
    const stop = feature.start();
    const afterStart = await runHook({
      request: { cwd: "/tmp", appendSystemPrompt: ["existing"], capabilities: { appendSystemPrompt: true } },
    });
    assert.ok(afterStart);
    assert.deepEqual(afterStart.appendSystemPrompt, ["existing", buildRemoteBrowserPrompt(":99")]);

    // Skips background and history sessions.
    assert.equal(await runHook({ request: { background: true, capabilities: { appendSystemPrompt: true } } }), undefined);
    assert.equal(await runHook({ request: { purpose: "history", capabilities: { appendSystemPrompt: true } } }), undefined);

    // Disable -> stops injecting.
    stop();
    assert.equal(await runHook({ request: { cwd: "/tmp", capabilities: { appendSystemPrompt: true } } }), undefined);

    feature.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
