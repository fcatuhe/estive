import { type FSWatcher, readFileSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { OmarchyThemeSnapshot } from "../../shared/omarchy-theme/theme.ts";
import { parseColorsToml, resolvePalette } from "./palette.ts";

export function omarchyCurrentDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const stateHome = env.XDG_STATE_HOME || join(home, ".local", "state");
  return join(stateHome, "omarchy", "current");
}

const UNAVAILABLE: OmarchyThemeSnapshot = {
  available: false,
  themeName: null,
  generation: null,
  appearance: null,
  colors: null,
};

export function readOmarchyTheme(currentDir: string = omarchyCurrentDir()): OmarchyThemeSnapshot {
  try {
    const themeName = readFileSync(join(currentDir, "theme.name"), "utf8").trim();
    if (!themeName) return UNAVAILABLE;
    let generation: string | null = null;
    try {
      generation = readFileSync(join(currentDir, "theme.generation"), "utf8").trim() || null;
    } catch {
      generation = null;
    }
    const toml = readFileSync(join(currentDir, "theme", "colors.toml"), "utf8");
    const resolved = resolvePalette(parseColorsToml(toml));
    if (!resolved) return UNAVAILABLE;
    return {
      available: true,
      themeName,
      generation,
      appearance: resolved.appearance,
      colors: resolved.colors,
    };
  } catch {
    return UNAVAILABLE;
  }
}

export type ThemeListener = (snapshot: OmarchyThemeSnapshot) => void;

export function createThemeWatcher(currentDir: string = omarchyCurrentDir(), options: { pollMs?: number; debounceMs?: number } = {}) {
  const pollMs = options.pollMs ?? 10_000;
  const debounceMs = options.debounceMs ?? 150;
  const listeners = new Set<ThemeListener>();
  let snapshot: OmarchyThemeSnapshot = readOmarchyTheme(currentDir);
  let lastKey = JSON.stringify(snapshot);
  // Each watch remembers the inode it was attached to. fs.watch follows the inode, not the
  // path, so if `current` (or its parent) is replaced, the old watcher keeps running against
  // the orphaned directory without emitting an error. Comparing inodes catches that, and an
  // event naming `current` itself (seen by the parent on any rename/create/delete of it, and by
  // the child when it is moved or deleted) forces a re-attach in case the inode was reused.
  type DirWatch = { watcher: FSWatcher; ino: number };
  const currentName = basename(currentDir);
  let childStale = false;
  let parentWatch: DirWatch | null = null;
  let childWatch: DirWatch | null = null;
  let running = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  function refresh() {
    const next = readOmarchyTheme(currentDir);
    const key = JSON.stringify(next);
    if (key === lastKey) return;
    snapshot = next;
    lastKey = key;
    for (const listener of listeners) listener(next);
  }

  function scheduleRefresh() {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!running) return;
      syncWatchers();
      refresh();
    }, debounceMs);
  }

  function inodeOf(dir: string): number | null {
    try {
      return statSync(dir).ino;
    } catch {
      return null;
    }
  }

  function openWatch(dir: string, ino: number): DirWatch | null {
    try {
      const watcher = watch(dir, (_event, filename) => {
        if (filename === currentName) childStale = true;
        scheduleRefresh();
      });
      const entry: DirWatch = { watcher, ino };
      const drop = () => {
        if (parentWatch === entry) parentWatch = null;
        if (childWatch === entry) childWatch = null;
      };
      watcher.on("error", () => {
        watcher.close();
        drop();
      });
      watcher.on("close", drop);
      return entry;
    } catch {
      return null;
    }
  }

  // Keep `existing` if it is still bound to the directory now at `dir`; otherwise close it and
  // attach a fresh watcher (or none, if `dir` is gone). The inode is read before watching, so a
  // swap racing the attach shows up as a mismatch on the next sync instead of being missed.
  function syncWatch(existing: DirWatch | null, dir: string, force = false): DirWatch | null {
    const ino = inodeOf(dir);
    if (existing && existing.ino === ino && !force) return existing;
    existing?.watcher.close();
    return ino === null ? null : openWatch(dir, ino);
  }

  function syncWatchers() {
    parentWatch = syncWatch(parentWatch, dirname(currentDir));
    const force = childStale;
    childStale = false;
    childWatch = syncWatch(childWatch, currentDir, force);
  }

  function closeWatchers() {
    parentWatch?.watcher.close();
    childWatch?.watcher.close();
    parentWatch = null;
    childWatch = null;
    childStale = false;
  }

  return {
    current(): OmarchyThemeSnapshot {
      return snapshot;
    },
    subscribe(listener: ThemeListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      if (running) return;
      running = true;
      syncWatchers();
      refresh();
      pollTimer = setInterval(() => {
        syncWatchers();
        refresh();
      }, pollMs);
    },
    stop() {
      running = false;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      if (pollTimer !== null) clearInterval(pollTimer);
      debounceTimer = null;
      pollTimer = null;
      closeWatchers();
      listeners.clear();
    },
  };
}
