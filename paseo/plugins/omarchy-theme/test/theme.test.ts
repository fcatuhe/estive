import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contrastRatio, parseColorsToml, parseHex, resolvePalette } from "../server/palette.ts";
import { readOmarchyTheme } from "../server/watcher.ts";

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
