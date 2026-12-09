import { type FSWatcher, readFileSync, watch } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { OmarchyThemeSnapshot } from "../shared/theme.ts";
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
  const watchers: FSWatcher[] = [];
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
      refresh();
    }, debounceMs);
  }

  function attachWatchers() {
    closeWatchers();
    // INFO: az 09dec26 watch both parent and current dir so atomic theme swaps on Linux trigger immediately
    for (const dir of [dirname(currentDir), currentDir]) {
      try {
        const w = watch(dir, () => scheduleRefresh());
        const drop = () => {
          const index = watchers.indexOf(w);
          if (index !== -1) watchers.splice(index, 1);
        };
        w.on("error", () => {
          w.close();
          drop();
        });
        w.on("close", drop);
        watchers.push(w);
      } catch {}
    }
  }

  function closeWatchers() {
    for (const w of watchers) w.close();
    watchers.length = 0;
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
      refresh();
      attachWatchers();
      pollTimer = setInterval(() => {
        if (watchers.length >= 2) return;
        attachWatchers();
        refresh();
      }, pollMs);
    },
    stop() {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      if (pollTimer !== null) clearInterval(pollTimer);
      debounceTimer = null;
      pollTimer = null;
      closeWatchers();
      listeners.clear();
    },
  };
}
