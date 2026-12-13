import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Drop orphaned pending entries older than 24 hours so stale crashes self-heal without manual purging. */
export const PENDING_REPLY_TTL_MS = 24 * 60 * 60 * 1000;

export interface PendingTurnReply {
  /** Base route ID from settings (`routes[].id`; parent route ID for `perTopicSessions`). */
  routeId: string;
  /** Effective route ID (`routeId` for fixed routes, `${routeId}:topic:${topicKey}` for forum topics). */
  effectiveRouteId: string;
  /** Paseo agent ID running the turn. */
  agentId: string;
  /** Telegram chat ID for final delivery. */
  chatId: string;
  /** Telegram forum thread ID for outbound delivery, omitted for General / non-forum chats. */
  topicId?: number;
  /** Whether the chat is a Telegram forum (needed for typing indicators in General). */
  isForum: boolean;
  /** Cached topic label for reconstructing forum topic runtimes. */
  topicLabel: string | null;
  /** Telegram message ID to reply to, when configured. */
  replyToMessageId?: number;
  /** Existing streaming preview bubble ID to edit (or replace with a rich message). */
  draftMessageId: number | null;
  /** Number of steers merged into this turn, passed to `extractLatestTurnReplies`. */
  steerCount: number;
  /** Number of logical assistant segments already delivered to Telegram in this turn. */
  deliveredCount?: number;
  /** Trimmed text of the most recently delivered segment, used to anchor recovery on long timelines. */
  lastDeliveredText?: string | null;
  /** Unix timestamp (ms) when the turn was accepted by Paseo. */
  startedAt: number;
}

export interface PendingReplyStore {
  load(nowMs?: number): Promise<PendingTurnReply[]>;
  upsert(entry: PendingTurnReply): Promise<void>;
  remove(effectiveRouteId: string): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Resolves the XDG state path for in-flight Telegram replies.
 * Uses `$XDG_STATE_HOME/estive/` (default `~/.local/state/estive/`), matching XDG persistent
 * runtime state semantics (survives reloads and reboots, separate from Paseo-managed `~/.paseo/`).
 */
export function defaultPendingRepliesPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const stateHome = env.XDG_STATE_HOME || join(home, ".local", "state");
  return join(stateHome, "estive", "telegram-bridge-pending.json");
}

function isValidPendingEntry(raw: unknown): raw is PendingTurnReply {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  if (typeof e.routeId !== "string" || e.routeId.length === 0) return false;
  if (typeof e.effectiveRouteId !== "string" || e.effectiveRouteId.length === 0) return false;
  if (typeof e.agentId !== "string" || e.agentId.length === 0) return false;
  if (typeof e.chatId !== "string" || e.chatId.length === 0) return false;
  if (e.topicId !== undefined && (typeof e.topicId !== "number" || !Number.isInteger(e.topicId) || e.topicId <= 0)) return false;
  if (typeof e.isForum !== "boolean") return false;
  if (e.topicLabel !== null && typeof e.topicLabel !== "string") return false;
  if (
    e.replyToMessageId !== undefined &&
    (typeof e.replyToMessageId !== "number" || !Number.isInteger(e.replyToMessageId) || e.replyToMessageId <= 0)
  ) {
    return false;
  }
  if (e.draftMessageId !== null && (typeof e.draftMessageId !== "number" || !Number.isInteger(e.draftMessageId) || e.draftMessageId <= 0)) {
    return false;
  }
  if (typeof e.steerCount !== "number" || !Number.isInteger(e.steerCount) || e.steerCount < 0) return false;
  if (
    e.deliveredCount !== undefined &&
    (typeof e.deliveredCount !== "number" || !Number.isInteger(e.deliveredCount) || e.deliveredCount < 0)
  ) {
    return false;
  }
  if (e.lastDeliveredText !== undefined && e.lastDeliveredText !== null && typeof e.lastDeliveredText !== "string") {
    return false;
  }
  if (typeof e.startedAt !== "number" || !Number.isFinite(e.startedAt) || e.startedAt <= 0) return false;
  return true;
}

export interface FilePendingReplyStoreOptions {
  ttlMs?: number;
}

/**
 * Atomic JSON store for in-flight Telegram replies.
 * - Holds only currently active turns (bounded by active routes, never grows over time).
 * - Deletes the backing file completely as soon as no turns are pending.
 * - Coalesces and serializes disk writes so rapid transitions never race.
 */
export class FilePendingReplyStore implements PendingReplyStore {
  private readonly filePath: string;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, PendingTurnReply>();
  private loaded = false;
  private dirty = false;
  private writeScheduled = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string = defaultPendingRepliesPath(), options: FilePendingReplyStoreOptions = {}) {
    this.filePath = filePath;
    this.ttlMs = options.ttlMs ?? PENDING_REPLY_TTL_MS;
  }

  async load(nowMs: number = Date.now()): Promise<PendingTurnReply[]> {
    await this.writeChain;
    this.entries.clear();
    let rawText: string;
    try {
      rawText = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.loaded = true;
        return [];
      }
      console.error("[telegram-bridge] failed to read pending replies state:", error instanceof Error ? error.message : String(error));
      this.loaded = true;
      return [];
    }

    let pruned = false;
    try {
      const parsed = JSON.parse(rawText) as { version?: unknown; entries?: unknown };
      const rawEntries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      if (!Array.isArray(parsed?.entries)) pruned = true;
      for (const item of rawEntries) {
        if (!isValidPendingEntry(item)) {
          pruned = true;
          continue;
        }
        if (nowMs - item.startedAt > this.ttlMs) {
          pruned = true;
          continue;
        }
        this.entries.set(item.effectiveRouteId, { ...item });
      }
    } catch (error) {
      console.error("[telegram-bridge] corrupt pending replies state, resetting:", error instanceof Error ? error.message : String(error));
      pruned = true;
    }

    this.loaded = true;
    if (pruned || this.entries.size === 0) {
      this.schedulePersist();
      await this.writeChain;
    }
    return Array.from(this.entries.values(), (entry) => ({ ...entry }));
  }

  async upsert(entry: PendingTurnReply): Promise<void> {
    this.entries.set(entry.effectiveRouteId, { ...entry });
    this.schedulePersist();
    await this.writeChain;
  }

  async remove(effectiveRouteId: string): Promise<void> {
    if (!this.entries.delete(effectiveRouteId) && this.loaded) {
      return;
    }
    this.schedulePersist();
    await this.writeChain;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private schedulePersist(): void {
    this.dirty = true;
    if (this.writeScheduled) return;
    this.writeScheduled = true;
    this.writeChain = this.writeChain
      .then(async () => {
        while (this.dirty) {
          this.dirty = false;
          await this.persistOnce();
        }
      })
      .finally(() => {
        this.writeScheduled = false;
        if (this.dirty) {
          this.schedulePersist();
        }
      });
  }

  private async persistOnce(): Promise<void> {
    const snapshot = Array.from(this.entries.values());
    if (snapshot.length === 0) {
      await rm(this.filePath, { force: true }).catch((error) => {
        console.error(
          "[telegram-bridge] failed to remove empty pending replies state:",
          error instanceof Error ? error.message : String(error),
        );
      });
      return;
    }

    const dir = dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(tmpPath, `${JSON.stringify({ version: 1, entries: snapshot }, null, 2)}\n`, { mode: 0o600 });
      await rename(tmpPath, this.filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      console.error("[telegram-bridge] failed to persist pending replies state:", error instanceof Error ? error.message : String(error));
    }
  }
}
