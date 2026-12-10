#!/usr/bin/env node
import { join, resolve } from "node:path";
import {
  buildPaseoOverlay,
  defaultPaseoDir,
  defaultPiDir,
  detectTailscale,
  readJsonObject,
  type SyncResult,
  syncJsonFile,
} from "./sync.ts";

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");

type TargetName = "pi" | "paseo";

function usage(): never {
  console.error(
    "usage: estive-config <diff|apply> [--dry-run] [--exit-code] [--tailscale] [--local-plugin] [--only <pi|paseo>] [--repo <dir>] [--pi-dir <dir>] [--paseo-dir <dir>]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const command = args.shift();
if (!command || !["diff", "apply"].includes(command)) usage();

let dryRun = command === "diff";
let exitCode = false;
let withTailscale = false;
let localPlugin = false;
let only: TargetName | undefined;
let repoRoot = DEFAULT_REPO_ROOT;
let piDir = defaultPiDir();
let paseoDir = defaultPaseoDir();

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--dry-run") dryRun = true;
  else if (arg === "--exit-code") exitCode = true;
  else if (arg === "--tailscale") withTailscale = true;
  else if (arg === "--local-plugin") localPlugin = true;
  else if (arg === "--only" && (args[i + 1] === "pi" || args[i + 1] === "paseo")) only = args[++i] as TargetName;
  else if (arg === "--repo" && args[i + 1]) repoRoot = resolve(args[++i]);
  else if (arg === "--pi-dir" && args[i + 1]) piDir = resolve(args[++i]);
  else if (arg === "--paseo-dir" && args[i + 1]) paseoDir = resolve(args[++i]);
  else usage();
}

function formatSummary(name: TargetName, result: SyncResult): string {
  const notes: string[] = [];
  if (result.created) notes.push(dryRun ? "would create" : "created");
  if (result.replacedSymlink) notes.push(dryRun ? "would detach symlink" : "detached symlink");
  if (result.changes.length > 0) {
    const verb = dryRun ? "would update" : "updated";
    const keys = result.changes.map((change) => `${change.status === "added" ? "+" : "~"}${change.path}`).join(", ");
    notes.push(`${verb} ${result.changes.length} key${result.changes.length === 1 ? "" : "s"} (${keys})`);
  }
  if (notes.length === 0) return `${name}: ${result.targetPath} (up to date)`;
  return `${name}: ${result.targetPath} — ${notes.join("; ")}`;
}

try {
  const targets: TargetName[] = only ? [only] : ["pi", "paseo"];
  const tailscale = withTailscale && targets.includes("paseo") ? detectTailscale() : undefined;
  let hasChanges = false;

  for (const target of targets) {
    if (target === "pi") {
      const overlay = readJsonObject(join(repoRoot, "config", "pi", "settings.json"));
      const result = syncJsonFile(join(piDir, "settings.json"), overlay, { dryRun });
      if (result.created || result.replacedSymlink || result.changes.length > 0) hasChanges = true;
      console.log(formatSummary("pi", result));
    } else {
      const targetPath = join(paseoDir, "config.json");
      let existing: Record<string, unknown> | undefined;
      try {
        existing = readJsonObject(targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const shared = readJsonObject(join(repoRoot, "config", "paseo", "config.json"));
      const overlay = buildPaseoOverlay(shared, {
        estivePluginPath: localPlugin ? resolve(repoRoot, "paseo", "plugins", "estive") : undefined,
        existing,
        tailscale,
      });
      const result = syncJsonFile(targetPath, overlay, { dryRun });
      if (result.created || result.replacedSymlink || result.changes.length > 0) hasChanges = true;
      console.log(formatSummary("paseo", result));
    }
  }

  process.exit(exitCode && hasChanges ? 1 : 0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
