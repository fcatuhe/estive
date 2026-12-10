import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type JsonObject = Record<string, unknown>;

export interface TailscaleEndpoint {
  ipv4: string;
  dnsName: string;
  port?: number;
}

export interface ConfigDiffEntry {
  path: string;
  status: "added" | "changed";
}

export interface SyncResult {
  targetPath: string;
  created: boolean;
  replacedSymlink: boolean;
  changes: ConfigDiffEntry[];
  wrote: boolean;
}

export function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepMerge(base: JsonObject, overlay: JsonObject): JsonObject {
  const result: JsonObject = { ...base };
  for (const [key, overlayValue] of Object.entries(overlay)) {
    const baseValue = result[key];
    if (isPlainObject(baseValue) && isPlainObject(overlayValue)) {
      result[key] = deepMerge(baseValue, overlayValue);
    } else {
      result[key] = structuredClone(overlayValue);
    }
  }
  return result;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

export function diffJson(current: JsonObject, next: JsonObject, prefix = ""): ConfigDiffEntry[] {
  const entries: ConfigDiffEntry[] = [];
  for (const [key, nextValue] of Object.entries(next)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!Object.hasOwn(current, key)) {
      entries.push({ path, status: "added" });
      continue;
    }
    const currentValue = current[key];
    if (isPlainObject(currentValue) && isPlainObject(nextValue)) {
      entries.push(...diffJson(currentValue, nextValue, path));
    } else if (!deepEqual(currentValue, nextValue)) {
      entries.push({ path, status: "changed" });
    }
  }
  return entries;
}

export function buildPaseoOverlay(
  sharedConfig: JsonObject,
  options: {
    estivePluginPath?: string;
    existing?: JsonObject;
    tailscale?: TailscaleEndpoint;
  } = {},
): JsonObject {
  const existingPlugins = isPlainObject(options.existing?.plugins) ? options.existing.plugins : undefined;
  const existingEstive = existingPlugins && isPlainObject(existingPlugins.estive) ? existingPlugins.estive : undefined;

  let overlay = structuredClone(sharedConfig);

  if (options.estivePluginPath && !existingEstive) {
    overlay = deepMerge(overlay, {
      plugins: {
        estive: {
          source: "directory",
          path: options.estivePluginPath,
          enabled: true,
        },
      },
    });
  }

  if (options.tailscale) {
    const port = options.tailscale.port ?? 6767;
    overlay = deepMerge(overlay, {
      daemon: {
        listen: `127.0.0.1:${port},${options.tailscale.ipv4}:${port}`,
        hostnames: [options.tailscale.dnsName],
      },
    });
  }

  return overlay;
}

export function detectTailscale(): TailscaleEndpoint {
  const ipv4 = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8" }).trim().split(/\r?\n/)[0]?.trim();
  if (!ipv4 || !/^\d+\.\d+\.\d+\.\d+$/.test(ipv4)) {
    throw new Error("Could not determine Tailscale IPv4 address from `tailscale ip -4`.");
  }
  const statusRaw = execFileSync("tailscale", ["status", "--json"], { encoding: "utf8" });
  const status = JSON.parse(statusRaw) as { Self?: { DNSName?: string } };
  const dnsName = status.Self?.DNSName?.replace(/\.$/, "").trim();
  if (!dnsName) {
    throw new Error("Could not determine Tailscale MagicDNS hostname from `tailscale status --json`.");
  }
  return { ipv4, dnsName };
}

export function defaultPiDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR ? resolve(env.PI_CODING_AGENT_DIR) : join(homedir(), ".pi", "agent");
}

export function defaultPaseoDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PASEO_HOME ? resolve(env.PASEO_HOME) : join(homedir(), ".paseo");
}

export function readJsonObject(filePath: string): JsonObject {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

export function syncJsonFile(targetPath: string, overlay: JsonObject, options: { dryRun?: boolean } = {}): SyncResult {
  let exists = false;
  let replacedSymlink = false;
  let existing: JsonObject = {};

  try {
    const stat = lstatSync(targetPath);
    exists = true;
    replacedSymlink = stat.isSymbolicLink();
    existing = readJsonObject(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }

  const merged = deepMerge(existing, overlay);
  const changes = diffJson(existing, merged);
  const needsWrite = !exists || replacedSymlink || changes.length > 0;

  if (needsWrite && !options.dryRun) {
    mkdirSync(dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tempPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    // renameSync atomically replaces symlinks without touching the old symlink target
    renameSync(tempPath, targetPath);
  }

  return {
    targetPath,
    created: !exists,
    replacedSymlink,
    changes,
    wrote: needsWrite && !options.dryRun,
  };
}
