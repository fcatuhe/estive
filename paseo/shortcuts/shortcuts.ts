import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ClassicLevel } from "classic-level";

export const PASEO_ORIGIN = "paseo://app";
export const SHORTCUT_OVERRIDES_KEY = "@paseo:keyboard-shortcut-overrides";

export type ShortcutOverride = string | null;
export type ShortcutOverrides = Record<string, ShortcutOverride>;
export type CoreBinding = { id: string; actionId: string; combo: string };
export type DiffStatus = "added" | "removed" | "changed" | "same";
export type DiffEntry = {
  id: string;
  status: DiffStatus;
  live: ShortcutOverride | undefined;
  target: ShortcutOverride | undefined;
  defaultBinding?: CoreBinding;
};

const PREFIX_LATIN1 = 0x01;
const PREFIX_UTF16 = 0x00;

export function encodeStorageKey(origin: string, key: string, encoding: "latin1" | "utf16" = "latin1"): Buffer {
  const prefix = Buffer.from(`_${origin}\0`, "latin1");
  if (encoding === "utf16") {
    return Buffer.concat([prefix, Buffer.from([PREFIX_UTF16]), Buffer.from(key, "utf16le")]);
  }
  return Buffer.concat([prefix, Buffer.from([PREFIX_LATIN1]), Buffer.from(key, "latin1")]);
}

export function encodeStorageValue(text: string): Buffer {
  if (/^[\x00-\xff]*$/.test(text)) {
    return Buffer.concat([Buffer.from([PREFIX_LATIN1]), Buffer.from(text, "latin1")]);
  }
  return Buffer.concat([Buffer.from([PREFIX_UTF16]), Buffer.from(text, "utf16le")]);
}

export function decodeStorageValue(buffer: Buffer): string {
  if (buffer.length === 0) return "";
  const flag = buffer[0];
  if (flag === PREFIX_LATIN1) return buffer.subarray(1).toString("latin1");
  if (flag === PREFIX_UTF16) return buffer.subarray(1).toString("utf16le");
  throw new Error(`Unsupported Chromium Local Storage encoding flag: 0x${flag.toString(16)}`);
}

export function sortOverrides(overrides: ShortcutOverrides): ShortcutOverrides {
  const sorted: ShortcutOverrides = {};
  for (const key of Object.keys(overrides).sort()) {
    sorted[key] = overrides[key];
  }
  return sorted;
}

export function parseOverrides(raw: string, source = "overrides"): ShortcutOverrides {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${source} must be a JSON object mapping binding ids to shortcut strings or null`);
  }
  const out: ShortcutOverrides = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value !== null && typeof value !== "string") {
      throw new Error(`${source}: value for "${key}" must be a string or null`);
    }
    out[key] = value;
  }
  return sortOverrides(out);
}

export function readTrackedOverrides(filePath: string): ShortcutOverrides {
  if (!existsSync(filePath)) return {};
  return parseOverrides(readFileSync(filePath, "utf8"), filePath);
}

export function writeTrackedOverrides(filePath: string, overrides: ShortcutOverrides): void {
  writeFileSync(filePath, `${JSON.stringify(sortOverrides(overrides), null, 2)}\n`, "utf8");
}

export function defaultPaseoUserDataDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.PASEO_USER_DATA_DIR) return env.PASEO_USER_DATA_DIR;
  if (platform === "darwin") return join(home, "Library", "Application Support", "Paseo");
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Paseo");
}

export function levelDbDir(userDataDir: string): string {
  return join(userDataDir, "Local Storage", "leveldb");
}

export function runningPaseoPid(userDataDir: string): number | null {
  const lockPath = join(userDataDir, "SingletonLock");
  let target: string;
  try {
    target = readlinkSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const match = target.match(/-(\d+)$/);
  if (!match) return null;
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return pid;
    if (code === "ESRCH") return null;
    throw error;
  }
}

async function getOptionalBuffer(db: ClassicLevel<Buffer, Buffer>, key: Buffer): Promise<Buffer | undefined> {
  try {
    return await db.get(key);
  } catch (error) {
    if ((error as { code?: string }).code === "LEVEL_NOT_FOUND") return undefined;
    throw error;
  }
}

export async function readLiveOverrides(userDataDir: string): Promise<ShortcutOverrides> {
  const sourceDir = levelDbDir(userDataDir);
  if (!existsSync(sourceDir)) {
    throw new Error(`Paseo Local Storage not found at ${sourceDir}: launch Paseo once first`);
  }
  // INFO: az 09dec26 copy without LOCK so diff and dump work while Paseo holds the live LevelDB lock
  const snapshotDir = mkdtempSync(join(tmpdir(), "paseo-shortcuts-"));
  try {
    cpSync(sourceDir, snapshotDir, {
      recursive: true,
      filter: (path) => !path.endsWith("/LOCK") && !path.endsWith("\\LOCK"),
    });
    const db = new ClassicLevel<Buffer, Buffer>(snapshotDir, {
      keyEncoding: "buffer",
      valueEncoding: "buffer",
      createIfMissing: false,
    });
    await db.open();
    try {
      const value =
        (await getOptionalBuffer(db, encodeStorageKey(PASEO_ORIGIN, SHORTCUT_OVERRIDES_KEY, "latin1"))) ??
        (await getOptionalBuffer(db, encodeStorageKey(PASEO_ORIGIN, SHORTCUT_OVERRIDES_KEY, "utf16")));
      if (!value) return {};
      return parseOverrides(decodeStorageValue(value), SHORTCUT_OVERRIDES_KEY);
    } finally {
      await db.close();
    }
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
}

export async function writeLiveOverrides(userDataDir: string, overrides: ShortcutOverrides): Promise<void> {
  const pid = runningPaseoPid(userDataDir);
  if (pid !== null) {
    throw new Error(`Paseo is running (pid ${pid}): quit Paseo first, Electron holds the Local Storage lock and overwrites state on exit`);
  }
  const dir = levelDbDir(userDataDir);
  if (!existsSync(dir)) {
    throw new Error(`Paseo Local Storage not found at ${dir}: launch Paseo once first`);
  }
  const sorted = sortOverrides(overrides);
  const latin1Key = encodeStorageKey(PASEO_ORIGIN, SHORTCUT_OVERRIDES_KEY, "latin1");
  const utf16Key = encodeStorageKey(PASEO_ORIGIN, SHORTCUT_OVERRIDES_KEY, "utf16");
  const db = new ClassicLevel<Buffer, Buffer>(dir, {
    keyEncoding: "buffer",
    valueEncoding: "buffer",
    createIfMissing: false,
  });
  await db.open();
  try {
    await db.del(utf16Key).catch(() => {});
    if (Object.keys(sorted).length === 0) {
      await db.del(latin1Key).catch(() => {});
    } else {
      await db.put(latin1Key, encodeStorageValue(JSON.stringify(sorted)));
    }
  } finally {
    await db.close();
  }
}

export function readCoreBindingsFromBundle(bundleText: string): Map<string, CoreBinding> {
  const bindings = new Map<string, CoreBinding>();
  const pattern = /\{id:"([^"]+)",actionId:"([^"]+)",combo:"((?:\\.|[^"\\])*)"/g;
  let searchFrom = 0;
  while (true) {
    const marker = bundleText.indexOf("CORE_BINDINGS", searchFrom);
    if (marker === -1) return bindings;
    searchFrom = marker + "CORE_BINDINGS".length;
    const arrayStart = bundleText.indexOf("[", searchFrom);
    if (arrayStart === -1) return bindings;
    let depth = 0;
    let arrayEnd = -1;
    let inString = false;
    let escaped = false;
    for (let i = arrayStart; i < bundleText.length; i++) {
      const ch = bundleText[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          arrayEnd = i + 1;
          break;
        }
      }
    }
    if (arrayEnd === -1) continue;
    const slice = bundleText.slice(arrayStart, arrayEnd);
    for (const match of slice.matchAll(pattern)) {
      const combo = JSON.parse(`"${match[3]}"`) as string;
      bindings.set(match[1], { id: match[1], actionId: match[2], combo });
    }
    if (bindings.size > 0) return bindings;
  }
}

export function loadCoreBindings(home: string = homedir()): Map<string, CoreBinding> {
  const candidates = [
    join(
      home,
      ".local",
      "share",
      "mise",
      "installs",
      "github-getpaseo-paseo",
      "latest",
      "resources",
      "app-dist",
      "_expo",
      "static",
      "js",
      "web",
    ),
    "/opt/Paseo/resources/app-dist/_expo/static/js/web",
    "/Applications/Paseo.app/Contents/Resources/app-dist/_expo/static/js/web",
  ];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir).filter((file) => file.startsWith("index-") && file.endsWith(".js"));
      for (const entry of entries) {
        const bindings = readCoreBindingsFromBundle(readFileSync(join(dir, entry), "utf8"));
        if (bindings.size > 0) return bindings;
      }
    } catch {
      continue;
    }
  }
  return new Map();
}

export function diffOverrides(
  live: ShortcutOverrides,
  target: ShortcutOverrides,
  defaults: Map<string, CoreBinding> = new Map(),
): DiffEntry[] {
  const ids = [...new Set([...Object.keys(live), ...Object.keys(target)])].sort();
  return ids.map((id) => {
    const hasLive = Object.hasOwn(live, id);
    const hasTarget = Object.hasOwn(target, id);
    const liveValue = hasLive ? live[id] : undefined;
    const targetValue = hasTarget ? target[id] : undefined;
    const status: DiffStatus = !hasLive ? "added" : !hasTarget ? "removed" : liveValue === targetValue ? "same" : "changed";
    const defaultBinding = defaults.get(id);
    return defaultBinding
      ? { id, status, live: liveValue, target: targetValue, defaultBinding }
      : { id, status, live: liveValue, target: targetValue };
  });
}

function formatValue(value: ShortcutOverride | undefined, defaultBinding?: CoreBinding): string {
  if (value === undefined) return defaultBinding ? `(default: ${defaultBinding.combo})` : "(default)";
  if (value === null) return "(unassigned)";
  return value;
}

export function formatDiff(entries: DiffEntry[], options: { showSame?: boolean } = {}): string {
  const changed = entries.filter((entry) => entry.status !== "same");
  if (changed.length === 0 && !options.showSame) {
    const count = entries.length;
    return `Paseo shortcuts are in sync with estive (${count === 0 ? "no overrides" : `${count} override${count === 1 ? "" : "s"}`}).`;
  }
  const visible = options.showSame ? entries : changed;
  return visible
    .map((entry) => {
      const marker = entry.status === "added" ? "+" : entry.status === "removed" ? "-" : entry.status === "changed" ? "~" : "=";
      const action = entry.defaultBinding ? `  [${entry.defaultBinding.actionId}]` : "";
      if (entry.status === "same") {
        const defaultNote = entry.defaultBinding ? `  (default: ${entry.defaultBinding.combo})` : "";
        return `${marker} ${entry.id}: ${formatValue(entry.target, entry.defaultBinding)}${defaultNote}${action}`;
      }
      const defaultNote = entry.status === "changed" && entry.defaultBinding ? `  (default: ${entry.defaultBinding.combo})` : "";
      return `${marker} ${entry.id}: ${formatValue(entry.live, entry.defaultBinding)} -> ${formatValue(entry.target, entry.defaultBinding)}${defaultNote}${action}`;
    })
    .join("\n");
}
