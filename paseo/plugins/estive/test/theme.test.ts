import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contrastRatio, parseColorsToml, parseHex, resolvePalette } from "../server/omarchy-theme/palette.ts";
import { registerOmarchyThemeServer, type ThemeWatcherLike } from "../server/omarchy-theme/index.ts";
import { createThemeWatcher, readOmarchyTheme } from "../server/omarchy-theme/watcher.ts";
import { type OmarchyThemeSnapshot, omarchyThemeEvents } from "../shared/omarchy-theme/theme.ts";

const TOKYO_NIGHT = `
mode = "dark"
accent = "#7aa2f7"
selection = "#292e42"
muted = "#414868"
background = "#1a1b26"
dark_background = "#13141c"
lighter_background = "#24283b"
foreground = "#a9b1d6"
dark_foreground = "#565f89"
`;

const CATPPUCCIN_LATTE = `
mode = "light"
accent = "#1e66f5"
selection = "#ccd0da"
muted = "#acb0be"
background = "#eff1f5"
dark_background = "#e3e4e8"
lighter_background = "#dce0e8"
foreground = "#4c4f69"
dark_foreground = "#9ca0b0"
`;

function hex(value: string) {
  const rgb = parseHex(value);
  assert.ok(rgb, `expected valid hex: ${value}`);
  return rgb;
}

test("parseColorsToml reads quoted and bare keys while skipping comments and headers", () => {
  const parsed = parseColorsToml(`
    # comment
    [section]
    mode = "dark"
    background = "#1a1b26" # trailing
    bare = #ffffff
  `);
  assert.deepEqual(parsed, { mode: "dark", background: "#1a1b26", bare: "#ffffff" });
});

test("resolvePalette maps dark and light Omarchy themes with readable text, muted text, and accents", () => {
  for (const [name, toml, expectedMode] of [
    ["tokyo-night", TOKYO_NIGHT, "dark"],
    ["catppuccin-latte", CATPPUCCIN_LATTE, "light"],
  ] as const) {
    const resolved = resolvePalette(parseColorsToml(toml));
    assert.ok(resolved, name);
    assert.equal(resolved.appearance, expectedMode);
    const { colors } = resolved;
    assert.ok(contrastRatio(hex(colors.foreground), hex(colors.background)) >= 7.0, `${name} fg`);
    assert.ok(contrastRatio(hex(colors.mutedForeground), hex(colors.background)) >= 4.5, `${name} muted`);
    assert.ok(contrastRatio(hex(colors.foregroundExtraMuted), hex(colors.background)) >= 3.0, `${name} extraMuted`);
    assert.ok(contrastRatio(hex(colors.accent), hex(colors.background)) >= 4.5, `${name} accent`);
    assert.ok(contrastRatio(hex(colors.border), hex(colors.raised)) >= 1.25, `${name} border`);
  }
});

test("resolvePalette handles every installed Omarchy theme when present on the host", (t) => {
  const themesDir = "/usr/share/omarchy/themes";
  if (!existsSync(themesDir)) {
    t.skip("no /usr/share/omarchy/themes on this machine");
    return;
  }
  const entries = readdirSync(themesDir).filter((name) => existsSync(join(themesDir, name, "colors.toml")));
  assert.ok(entries.length > 0);
  for (const name of entries) {
    const toml = readFileSync(join(themesDir, name, "colors.toml"), "utf8");
    const resolved = resolvePalette(parseColorsToml(toml));
    assert.ok(resolved, `${name} should resolve`);
    const { colors } = resolved;
    assert.ok(contrastRatio(hex(colors.foreground), hex(colors.background)) >= 7.0, `${name} fg`);
    assert.ok(contrastRatio(hex(colors.mutedForeground), hex(colors.background)) >= 4.5, `${name} muted`);
    assert.ok(contrastRatio(hex(colors.accent), hex(colors.background)) >= 4.5, `${name} accent`);
  }
});

test("readOmarchyTheme reads state directory and returns unavailable when missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "omarchy-theme-test-"));
  try {
    assert.equal(readOmarchyTheme(dir).available, false);
    mkdirSync(join(dir, "theme"), { recursive: true });
    writeFileSync(join(dir, "theme.name"), "tokyo-night\n");
    writeFileSync(join(dir, "theme.generation"), "42\n");
    writeFileSync(join(dir, "theme", "colors.toml"), TOKYO_NIGHT);
    const snapshot = readOmarchyTheme(dir);
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.themeName, "tokyo-night");
    assert.equal(snapshot.generation, "42");
    assert.equal(snapshot.appearance, "dark");
    assert.equal(snapshot.colors.background, "#1a1b26");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createThemeWatcher detects an atomic swap of the current theme directory without polling", async () => {
  const root = mkdtempSync(join(tmpdir(), "omarchy-swap-test-"));
  const current = join(root, "current");
  const next = join(root, "next");
  const prev = join(root, "prev");
  mkdirSync(join(current, "theme"), { recursive: true });
  writeFileSync(join(current, "theme.name"), "tokyo-night\n");
  writeFileSync(join(current, "theme.generation"), "1\n");
  writeFileSync(join(current, "theme", "colors.toml"), TOKYO_NIGHT);

  const watcher = createThemeWatcher(current, { pollMs: 60_000, debounceMs: 20 });
  const waitForTheme = (themeName: string, label: string) =>
    new Promise<string | null>((resolve, reject) => {
      let unsubscribe = () => {};
      const timeout = setTimeout(() => {
        unsubscribe();
        reject(new Error(`timed out waiting for ${label}`));
      }, 2_000);
      unsubscribe = watcher.subscribe((snapshot) => {
        if (snapshot.available && snapshot.themeName === themeName) {
          clearTimeout(timeout);
          unsubscribe();
          resolve(snapshot.themeName);
        }
      });
    });
  try {
    watcher.start();
    assert.equal(watcher.current().themeName, "tokyo-night");

    // Replace the whole `current` directory.
    const swapped = waitForTheme("catppuccin-latte", "atomic theme swap");
    mkdirSync(join(next, "theme"), { recursive: true });
    writeFileSync(join(next, "theme.name"), "catppuccin-latte\n");
    writeFileSync(join(next, "theme.generation"), "2\n");
    writeFileSync(join(next, "theme", "colors.toml"), CATPPUCCIN_LATTE);
    renameSync(current, prev);
    renameSync(next, current);
    assert.equal(await swapped, "catppuccin-latte");

    // Then swap `current/theme` inside the new directory the way omarchy-theme-set does. This
    // only fires if the watcher re-attached to the replacement `current` directory.
    const followed = waitForTheme("tokyo-night-again", "theme swap inside the replaced directory");
    mkdirSync(join(current, "next-theme"));
    writeFileSync(join(current, "next-theme", "colors.toml"), TOKYO_NIGHT);
    rmSync(join(current, "theme"), { recursive: true, force: true });
    renameSync(join(current, "next-theme"), join(current, "theme"));
    writeFileSync(join(current, "theme.name"), "tokyo-night-again\n");
    assert.equal(await followed, "tokyo-night-again");
    assert.equal(watcher.current().appearance, "dark");
  } finally {
    watcher.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("registerOmarchyThemeServer starts watching lazily on first subscriber and stops when all disconnect", () => {
  const unavailable: OmarchyThemeSnapshot = {
    available: false,
    themeName: null,
    generation: null,
    appearance: null,
    colors: null,
  };
  let starts = 0;
  let stops = 0;
  let current: OmarchyThemeSnapshot = unavailable;
  const listeners = new Set<(snapshot: OmarchyThemeSnapshot) => void>();
  const watcher: ThemeWatcherLike = {
    current: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      starts += 1;
    },
    stop() {
      stops += 1;
    },
  };

  let handler: ((input: unknown, ctx: { push: (value: OmarchyThemeSnapshot) => Promise<void>; signal: AbortSignal }) => void) | null = null;
  const fakeServer = {
    handle(contract: unknown, fn: typeof handler) {
      assert.equal(contract, omarchyThemeEvents);
      handler = fn;
    },
  };

  const dispose = registerOmarchyThemeServer(fakeServer as never, watcher);
  assert.equal(starts, 0);
  assert.equal(stops, 0);
  assert.ok(handler);

  const ac1 = new AbortController();
  const seen1: OmarchyThemeSnapshot[] = [];
  handler({}, { push: async (v) => void seen1.push(v), signal: ac1.signal });
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  assert.equal(seen1.length, 1);

  const ac2 = new AbortController();
  const seen2: OmarchyThemeSnapshot[] = [];
  handler({}, { push: async (v) => void seen2.push(v), signal: ac2.signal });
  assert.equal(starts, 1);
  assert.equal(seen2.length, 1);

  const resolved = resolvePalette(parseColorsToml(TOKYO_NIGHT));
  assert.ok(resolved);
  current = {
    available: true,
    themeName: "tokyo-night",
    generation: "1",
    appearance: resolved.appearance,
    colors: resolved.colors,
  };
  for (const listener of listeners) listener(current);
  assert.equal(seen1.length, 2);
  assert.equal(seen2.length, 2);

  ac1.abort();
  assert.equal(stops, 0);
  ac2.abort();
  assert.equal(stops, 1);

  dispose();
});
