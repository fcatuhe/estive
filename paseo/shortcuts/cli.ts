#!/usr/bin/env node
import { join, resolve } from "node:path";
import {
  defaultPaseoUserDataDir,
  diffOverrides,
  formatDiff,
  loadCoreBindings,
  readLiveOverrides,
  readTrackedOverrides,
  writeLiveOverrides,
  writeTrackedOverrides,
} from "./shortcuts.ts";

const DEFAULT_FILE = resolve(import.meta.dirname, "..", "..", "config", "paseo", "shortcuts.json");

function usage(): never {
  console.error("usage: paseo-shortcuts <diff|dump|apply> [--all] [--dry-run] [--exit-code] [--file <path>] [--user-data <dir>]");
  process.exit(2);
}

const args = process.argv.slice(2);
const command = args.shift();
if (!command || !["diff", "dump", "apply"].includes(command)) usage();

let filePath = DEFAULT_FILE;
let userDataDir = defaultPaseoUserDataDir();
let showAll = false;
let dryRun = false;
let exitCode = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--all") showAll = true;
  else if (arg === "--dry-run") dryRun = true;
  else if (arg === "--exit-code") exitCode = true;
  else if (arg === "--file" && args[i + 1]) filePath = resolve(args[++i]);
  else if (arg === "--user-data" && args[i + 1]) userDataDir = resolve(args[++i]);
  else usage();
}

try {
  const defaults = loadCoreBindings();
  const live = await readLiveOverrides(userDataDir);
  const tracked = readTrackedOverrides(filePath);

  if (command === "diff") {
    const entries = diffOverrides(live, tracked, defaults);
    console.log(formatDiff(entries, { showSame: showAll }));
    process.exit(exitCode && entries.some((entry) => entry.status !== "same") ? 1 : 0);
  }

  if (command === "dump") {
    const entries = diffOverrides(tracked, live, defaults);
    writeTrackedOverrides(filePath, live);
    if (entries.some((entry) => entry.status !== "same")) {
      console.log(formatDiff(entries, { showSame: showAll }));
    }
    console.log(`Wrote ${Object.keys(live).length} override${Object.keys(live).length === 1 ? "" : "s"} to ${filePath}`);
    process.exit(0);
  }

  if (command === "apply") {
    const entries = diffOverrides(live, tracked, defaults);
    const hasChanges = entries.some((entry) => entry.status !== "same");
    console.log(formatDiff(entries, { showSame: showAll }));
    if (!hasChanges) process.exit(0);
    if (dryRun) {
      console.log(`Dry run: would write ${Object.keys(tracked).length} override(s) into ${join(userDataDir, "Local Storage", "leveldb")}`);
      process.exit(0);
    }
    await writeLiveOverrides(userDataDir, tracked);
    console.log(`Applied ${Object.keys(tracked).length} override${Object.keys(tracked).length === 1 ? "" : "s"} to Paseo.`);
    process.exit(0);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
