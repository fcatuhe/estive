import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface TopicNameStore {
  load(): Promise<Record<string, string>>;
  set(key: string, name: string): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Resolves the XDG state path for persisted Telegram forum topic names.
 * Survives plugin reloads and reboots so renamed/discovered topics keep their name
 * without needing manual `topicOverrides.<id>.topicName` entries in `telegram.json`.
 */
export function defaultTopicNamesPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const stateHome = env.XDG_STATE_HOME || join(home, ".local", "state");
  return join(stateHome, "estive", "telegram-bridge-topics.json");
}

export class FileTopicNameStore implements TopicNameStore {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private entries = new Map<string, string>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string = defaultTopicNamesPath(), maxEntries = 200) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
  }

  async load(): Promise<Record<string, string>> {
    this.entries.clear();
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof key === "string" && key.length > 0 && typeof val === "string" && val.trim().length > 0) {
            this.entries.set(key, val.trim());
          }
        }
      }
    } catch {
      // Missing or corrupt file starts fresh.
    }
    this.loaded = true;
    return Object.fromEntries(this.entries);
  }

  async set(key: string, name: string): Promise<void> {
    const clean = name.trim();
    if (!key || !clean) return;
    if (!this.loaded) {
      await this.load();
    }
    if (this.entries.get(key) === clean) return;
    this.entries.delete(key);
    this.entries.set(key, clean);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const snapshot = Object.fromEntries(this.entries);
    this.writeChain = this.writeChain
      .then(() => this.persist(snapshot))
      .catch((error) => console.error("[telegram-bridge] failed to persist topic names:", error));
    await this.writeChain;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async persist(data: Record<string, string>): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.filePath);
  }
}
