import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClassicLevel } from "classic-level";
import {
  decodeStorageValue,
  diffOverrides,
  encodeStorageKey,
  encodeStorageValue,
  formatDiff,
  levelDbDir,
  PASEO_ORIGIN,
  parseOverrides,
  readCoreBindingsFromBundle,
  readLiveOverrides,
  readTrackedOverrides,
  runningPaseoPid,
  SHORTCUT_OVERRIDES_KEY,
  writeLiveOverrides,
  writeTrackedOverrides,
} from "./shortcuts.ts";

async function createFakePaseoProfile(): Promise<string> {
  const userDataDir = mkdtempSync(join(tmpdir(), "paseo-shortcuts-test-"));
  const dbDir = levelDbDir(userDataDir);
  mkdirSync(dbDir, { recursive: true });
  const db = new ClassicLevel<Buffer, Buffer>(dbDir, { keyEncoding: "buffer", valueEncoding: "buffer" });
  await db.open();
  await db.put(Buffer.from("VERSION", "latin1"), Buffer.from("1", "latin1"));
  await db.close();
  return userDataDir;
}

test("encodes and decodes Chromium Local Storage values in latin1 and utf16le", () => {
  const ascii = '{"a":"Alt+ArrowLeft"}';
  const asciiBuf = encodeStorageValue(ascii);
  assert.equal(asciiBuf[0], 0x01);
  assert.equal(decodeStorageValue(asciiBuf), ascii);

  const unicode = '{"a":"Alt+é"}';
  const unicodeBuf = encodeStorageValue(unicode);
  assert.equal(unicodeBuf[0], 0x01);
  assert.equal(decodeStorageValue(unicodeBuf), unicode);

  const wide = '{"a":"Alt+→"}';
  const wideBuf = encodeStorageValue(wide);
  assert.equal(wideBuf[0], 0x00);
  assert.equal(decodeStorageValue(wideBuf), wide);
});

test("parseOverrides sorts keys, allows null unassigned combos, and rejects non-string values", () => {
  assert.deepEqual(Object.keys(parseOverrides('{"z":"Alt+Right","a":null}')), ["a", "z"]);
  assert.deepEqual(parseOverrides('{"a":null,"b":"Alt+ArrowLeft"}'), { a: null, b: "Alt+ArrowLeft" });
  assert.throws(() => parseOverrides("[]"));
  assert.throws(() => parseOverrides('{"a":123}'));
});

test("diffOverrides and formatDiff show added, removed, changed, and default annotations", () => {
  const defaults = new Map([
    ["tab-prev", { id: "tab-prev", actionId: "paseo/workspace.tab.previous", combo: "Alt+Shift+[" }],
    ["tab-next", { id: "tab-next", actionId: "paseo/workspace.tab.next", combo: "Alt+Shift+]" }],
    ["cmd-k", { id: "cmd-k", actionId: "paseo/command-center.toggle", combo: "Ctrl+K" }],
  ]);
  const live = { "cmd-k": "Ctrl+P", "tab-prev": "Ctrl+Left" };
  const target = { "tab-prev": "Alt+ArrowLeft", "tab-next": null };
  const entries = diffOverrides(live, target, defaults);
  assert.deepEqual(
    entries.map((e) => [e.id, e.status]),
    [
      ["cmd-k", "removed"],
      ["tab-next", "added"],
      ["tab-prev", "changed"],
    ],
  );
  const text = formatDiff(entries);
  assert.match(text, /^- cmd-k: Ctrl\+P -> \(default: Ctrl\+K\)  \[paseo\/command-center\.toggle\]$/m);
  assert.match(text, /^\+ tab-next: \(default: Alt\+Shift\+\]\) -> \(unassigned\)  \[paseo\/workspace\.tab\.next\]$/m);
  assert.match(text, /^~ tab-prev: Ctrl\+Left -> Alt\+ArrowLeft  \(default: Alt\+Shift\+\[\)  \[paseo\/workspace\.tab\.previous\]$/m);
  assert.equal(formatDiff(diffOverrides(target, target, defaults)), "Paseo shortcuts are in sync with estive (2 overrides).");
});

test("readCoreBindingsFromBundle parses CORE_BINDINGS entries including escaped backslashes", () => {
  const snippet =
    'y.registerBindings(r(d[6]).CORE_BINDINGS),3063,[46,320]);Object.defineProperty(e,"CORE_BINDINGS",{});const o=[{id:"tab-prev",actionId:"paseo/workspace.tab.previous",combo:"Alt+Shift+[",when:{mac:!1}},{id:"split-right",actionId:"paseo/workspace.pane.split.right",combo:"Cmd+\\\\",when:{mac:!0}}];';
  const bindings = readCoreBindingsFromBundle(snippet);
  assert.deepEqual(bindings.get("tab-prev"), {
    id: "tab-prev",
    actionId: "paseo/workspace.tab.previous",
    combo: "Alt+Shift+[",
  });
  assert.deepEqual(bindings.get("split-right"), {
    id: "split-right",
    actionId: "paseo/workspace.pane.split.right",
    combo: "Cmd+\\",
  });
});

test("runningPaseoPid detects a live SingletonLock and ignores a stale or missing one", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-lock-test-"));
  try {
    assert.equal(runningPaseoPid(dir), null);
    symlinkSync(`test-host-${process.pid}`, join(dir, "SingletonLock"));
    assert.equal(runningPaseoPid(dir), process.pid);
    rmSync(join(dir, "SingletonLock"));
    symlinkSync("test-host-99999999", join(dir, "SingletonLock"));
    assert.equal(runningPaseoPid(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reads and writes Paseo Local Storage LevelDB, works with a live LOCK on read, and refuses write while running", async () => {
  const userDataDir = await createFakePaseoProfile();
  try {
    assert.deepEqual(await readLiveOverrides(userDataDir), {});

    const desired = {
      "workspace-tab-navigate-relative-alt-shift-left": "Alt+ArrowLeft",
      "workspace-tab-navigate-relative-alt-shift-right": "Alt+ArrowRight",
    };
    await writeLiveOverrides(userDataDir, desired);
    assert.deepEqual(await readLiveOverrides(userDataDir), desired);

    // Simulates Paseo running: readLiveOverrides copies without LOCK, while writeLiveOverrides refuses.
    writeFileSync(join(levelDbDir(userDataDir), "LOCK"), "");
    symlinkSync(`test-host-${process.pid}`, join(userDataDir, "SingletonLock"));
    assert.deepEqual(await readLiveOverrides(userDataDir), desired);
    await assert.rejects(() => writeLiveOverrides(userDataDir, {}), /Paseo is running/);

    rmSync(join(userDataDir, "SingletonLock"));
    await writeLiveOverrides(userDataDir, {});
    assert.deepEqual(await readLiveOverrides(userDataDir), {});

    // Reads overrides even when stored under a UTF-16LE key.
    const db = new ClassicLevel<Buffer, Buffer>(levelDbDir(userDataDir), { keyEncoding: "buffer", valueEncoding: "buffer" });
    await db.open();
    await db.put(encodeStorageKey(PASEO_ORIGIN, SHORTCUT_OVERRIDES_KEY, "utf16"), encodeStorageValue('{"a":"Alt+ArrowLeft"}'));
    await db.close();
    assert.deepEqual(await readLiveOverrides(userDataDir), { a: "Alt+ArrowLeft" });
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("writeTrackedOverrides writes sorted JSON that readTrackedOverrides reads back", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-tracked-"));
  try {
    const file = join(dir, "shortcuts.json");
    assert.deepEqual(readTrackedOverrides(file), {});
    writeTrackedOverrides(file, { z: "Alt+ArrowRight", a: "Alt+ArrowLeft" });
    assert.deepEqual(readTrackedOverrides(file), { a: "Alt+ArrowLeft", z: "Alt+ArrowRight" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
