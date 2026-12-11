import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PaseoAgentSendOptions } from "@getpaseo/client";
import type { ResolvedTelegramRoute } from "../../shared/telegram-bridge/settings.ts";
import { expandHome, isPathWithin } from "../agent-airial/airial.ts";
import { type InboundMediaRef, type TelegramMessage, extractInboundMedia, isInlineImageMimeType, isSenderAllowed } from "./format.ts";
import { extensionForMime, guessContentType } from "./links.ts";
import { TELEGRAM_MAX_DOWNLOAD_BYTES, type TelegramFileDownloader, TelegramFileTooLargeError } from "./telegram-api.ts";

/** Inbound media lives inside the route workspace so airial-sandboxed agents can read it. */
export const TELEGRAM_INBOX_DIRNAME = ".telegram-inbox";
/**
 * Cap on the raw bytes of images sent inline (base64) in one `agent.send`, keeping WebSocket/relay
 * frames small. Images above the cap stay on disk and are referenced by path only.
 */
export const INLINE_IMAGE_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
export const MEDIA_GROUP_QUIET_MS = 500;
export const MEDIA_GROUP_MAX_ITEMS = 10;

export type AgentImageInput = NonNullable<PaseoAgentSendOptions["images"]>[number];
export type AgentAttachmentInput = NonNullable<PaseoAgentSendOptions["attachments"]>[number];

const SAFE_EXTENSION = /^\.[a-z0-9]{1,10}$/;

function safeExtensionOf(name: string | undefined | null): string {
  if (!name) return "";
  const ext = path.posix.extname(name.split(/[\\/]/).pop() ?? "").toLowerCase();
  return SAFE_EXTENSION.test(ext) ? ext : "";
}

export function inferExtension(mimeType?: string | null, telegramFilePath?: string | null): string {
  return extensionForMime(mimeType) ?? safeExtensionOf(telegramFilePath) ?? "";
}

export function resolveInboundMimeType(ref: InboundMediaRef, telegramFilePath?: string | null): string {
  if (ref.mimeType) return ref.mimeType.toLowerCase();
  const ext = safeExtensionOf(ref.fileName) || safeExtensionOf(telegramFilePath);
  return ext ? guessContentType(`file${ext}`) : "application/octet-stream";
}

/**
 * Turns an untrusted Telegram file name into a safe single path segment: basename only, no
 * control/bidi characters, no `..`, no leading dots (hidden files) or dashes (CLI flags), bounded
 * length. Falls back to `fallbackBase` + an extension inferred from the MIME type / Telegram path.
 */
export function sanitizeInboundFileName(
  raw: string | undefined | null,
  options: { fallbackBase: string; mimeType?: string | null; telegramFilePath?: string | null },
): string {
  let name = (raw ?? "").normalize("NFC");
  name = name.split(/[\\/]/).pop() ?? "";
  name = name
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s-]+/, "")
    .replace(/[.\s]+$/, "");

  let ext = path.posix.extname(name).toLowerCase();
  let base = ext ? name.slice(0, -ext.length) : name;
  if (ext && !SAFE_EXTENSION.test(ext)) {
    base = name;
    ext = "";
  }
  base = base.trim();
  if (!base) {
    base = options.fallbackBase;
    ext = ext || inferExtension(options.mimeType, options.telegramFilePath);
  }
  if (base.length > 100) base = base.slice(0, 100).trimEnd();
  const result = `${base}${ext}`;
  // Final belt-and-braces: must be a single, non-special path segment.
  if (result === "." || result === ".." || result.includes("/") || result.includes("\\") || result.length === 0) {
    return `${options.fallbackBase}${inferExtension(options.mimeType, options.telegramFilePath)}`;
  }
  return result;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatInboxDate(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function formatInboxTime(now: Date): string {
  return `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
}

export function defaultInboundBaseName(ref: InboundMediaRef, now: Date): string {
  const prefix = ref.kind === "document" ? "fichier" : ref.kind === "animation" ? "gif" : ref.kind;
  return `${prefix}-${formatInboxTime(now)}`;
}

/** Human-readable French file size (`512 o`, `245 Ko`, `1,2 Mo`). */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
  const mb = bytes / (1024 * 1024);
  return `${(mb >= 10 ? Math.round(mb).toString() : mb.toFixed(1)).replace(".", ",")} Mo`;
}

/** True when `child` is strictly below `parent` (both absolute, already canonicalized). */
export function isPathStrictlyInside(child: string, parent: string): boolean {
  return child !== parent && isPathWithin(child, parent, undefined, (p) => p);
}

/** Resolves and creates `<realWorkspace>/.telegram-inbox/<YYYY-MM-DD>`, refusing symlink escapes. */
export async function ensureInboxDayDir(workspaceCwd: string, now: Date): Promise<{ inboxRoot: string; dayDir: string }> {
  const workspace = await realpath(expandHome(workspaceCwd));
  const inboxPath = path.join(workspace, TELEGRAM_INBOX_DIRNAME);
  await mkdir(inboxPath, { recursive: true });
  const inboxRoot = await realpath(inboxPath);
  if (!isPathStrictlyInside(inboxRoot, workspace)) {
    throw new Error(`Refusing Telegram inbox outside workspace: ${inboxRoot}`);
  }
  const dayPath = path.join(inboxRoot, formatInboxDate(now));
  await mkdir(dayPath, { recursive: true });
  const dayDir = await realpath(dayPath);
  if (!isPathStrictlyInside(dayDir, inboxRoot)) {
    throw new Error(`Refusing Telegram inbox day directory outside inbox: ${dayDir}`);
  }
  return { inboxRoot, dayDir };
}

/**
 * Writes bytes to `<workspace>/.telegram-inbox/<date>/<name>` with exclusive create (never
 * overwrites, never follows a planted symlink), suffixing `-2`, `-3`… on collisions.
 */
export async function saveInboundFile(params: { workspaceCwd: string; fileName: string; data: Uint8Array; now: Date }): Promise<string> {
  const { inboxRoot, dayDir } = await ensureInboxDayDir(params.workspaceCwd, params.now);
  const safeName = path.basename(params.fileName);
  if (!safeName || safeName === "." || safeName === ".." || safeName !== params.fileName) {
    throw new Error(`Unsafe inbound file name: ${params.fileName}`);
  }
  const ext = path.extname(safeName);
  const base = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let attempt = 0; attempt < 1000; attempt++) {
    const candidate = attempt === 0 ? safeName : attempt === 999 ? `${base}-${randomUUID()}${ext}` : `${base}-${attempt + 1}${ext}`;
    const dest = path.join(dayDir, candidate);
    if (!isPathStrictlyInside(dest, inboxRoot)) {
      throw new Error(`Refusing inbound file path outside inbox: ${dest}`);
    }
    try {
      await writeFile(dest, params.data, { flag: "wx", mode: 0o644 });
      return dest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("Could not allocate a unique inbound file name");
}

export interface InboundMediaSource {
  ref: InboundMediaRef;
  quoted: boolean;
}

/**
 * Lists the media to download for a triggered turn. Messages from senders that fail
 * `isSenderAllowed` are skipped here so nothing is ever downloaded on their behalf. When the turn
 * has no media of its own, the media of the replied-to message is attached as a quoted file.
 */
export function selectInboundMediaSources(
  route: ResolvedTelegramRoute,
  messages: readonly TelegramMessage[],
  primary?: TelegramMessage,
): InboundMediaSource[] {
  if (!route.receiveMedia) return [];
  const out: InboundMediaSource[] = [];
  const seen = new Set<string>();
  const push = (ref: InboundMediaRef | null, quoted: boolean) => {
    if (!ref) return;
    const key = ref.fileUniqueId ?? ref.fileId;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ref, quoted });
  };
  for (const msg of messages) {
    if (!isSenderAllowed(route, msg)) continue;
    push(extractInboundMedia(msg), false);
  }
  const anchor = primary ?? messages[0];
  if (out.length === 0 && anchor?.reply_to_message && isSenderAllowed(route, anchor)) {
    push(extractInboundMedia(anchor.reply_to_message), true);
  }
  return out;
}

export interface SavedInboundFile {
  ref: InboundMediaRef;
  quoted: boolean;
  /** Name shown to the agent (original Telegram name when present). */
  displayName: string;
  mimeType: string;
  size: number;
  /** Absolute path inside `<workspace>/.telegram-inbox/`. */
  path: string;
  /** Inline-eligible raster image (JPEG/PNG/WebP/GIF). */
  isImage: boolean;
  /** Raw bytes, retained only for inline-eligible images. */
  data?: Buffer;
}

export type InboundMediaFailureReason = "too_large" | "download_failed";

export interface InboundMediaFailure {
  ref: InboundMediaRef;
  quoted: boolean;
  displayName: string;
  reason: InboundMediaFailureReason;
}

export interface CollectedInboundMedia {
  files: SavedInboundFile[];
  failures: InboundMediaFailure[];
}

function displayNameFor(ref: InboundMediaRef): string {
  if (ref.fileName?.trim()) return ref.fileName.trim();
  switch (ref.kind) {
    case "photo":
      return "photo";
    case "sticker":
      return "sticker";
    case "video":
      return "vidéo";
    case "animation":
      return "GIF";
    default:
      return "fichier";
  }
}

export async function downloadInboundMedia(params: {
  sources: readonly InboundMediaSource[];
  downloader: TelegramFileDownloader;
  workspaceCwd: string;
  now?: Date;
  signal?: AbortSignal;
  maxBytes?: number;
}): Promise<CollectedInboundMedia> {
  const maxBytes = params.maxBytes ?? TELEGRAM_MAX_DOWNLOAD_BYTES;
  const now = params.now ?? new Date();
  const files: SavedInboundFile[] = [];
  const failures: InboundMediaFailure[] = [];

  for (const { ref, quoted } of params.sources) {
    if (params.signal?.aborted) break;
    const displayName = displayNameFor(ref);
    if (typeof ref.fileSize === "number" && ref.fileSize > maxBytes) {
      failures.push({ ref, quoted, displayName, reason: "too_large" });
      continue;
    }
    try {
      const downloaded = await params.downloader.downloadFileWithMeta(ref.fileId, { maxBytes, signal: params.signal });
      const mimeType = resolveInboundMimeType(ref, downloaded.filePath);
      const fileName = sanitizeInboundFileName(ref.fileName, {
        fallbackBase: defaultInboundBaseName(ref, now),
        mimeType,
        telegramFilePath: downloaded.filePath,
      });
      const savedPath = await saveInboundFile({ workspaceCwd: params.workspaceCwd, fileName, data: downloaded.buffer, now });
      const isImage = isInlineImageMimeType(mimeType);
      files.push({
        ref,
        quoted,
        displayName: ref.fileName?.trim() ? displayName : path.basename(savedPath),
        mimeType,
        size: downloaded.buffer.byteLength,
        path: savedPath,
        isImage,
        ...(isImage ? { data: downloaded.buffer } : {}),
      });
    } catch (error) {
      if (params.signal?.aborted) break;
      const reason: InboundMediaFailureReason = error instanceof TelegramFileTooLargeError ? "too_large" : "download_failed";
      if (reason === "download_failed") {
        console.error("[telegram-bridge] inbound media download failed:", error instanceof Error ? error.message : String(error));
      }
      failures.push({ ref, quoted, displayName, reason });
    }
  }
  return { files, failures };
}

export function formatInboundMediaWarning(failure: InboundMediaFailure, maxBytes = TELEGRAM_MAX_DOWNLOAD_BYTES): string {
  const maxMb = Math.round(maxBytes / (1024 * 1024));
  const suffix = failure.ref.fileName ? ` (${failure.ref.fileName})` : "";
  return failure.reason === "too_large"
    ? `⚠️ Fichier trop volumineux (max ${maxMb} Mo)${suffix}.`
    : `⚠️ Impossible de télécharger le fichier${suffix}.`;
}

export interface InboundMediaPayload {
  /** Structured block appended to the prompt text (one line per file). */
  promptBlock: string;
  images: AgentImageInput[];
  attachments: AgentAttachmentInput[];
}

/**
 * Builds the `agent.send` payload for received media:
 * - every file gets a prompt line with name, MIME, size and its exact on-disk path;
 * - images go inline as base64 `images` while the running total stays under `inlineImageMaxTotalBytes`;
 * - other files (and images over the inline cap) are referenced as Paseo `uploaded_file` attachments,
 *   which every provider renders as a path reference.
 */
export function buildInboundMediaPayload(
  collected: CollectedInboundMedia,
  options: { inlineImageMaxTotalBytes?: number; maxBytes?: number } = {},
): InboundMediaPayload {
  const cap = options.inlineImageMaxTotalBytes ?? INLINE_IMAGE_MAX_TOTAL_BYTES;
  const maxMb = Math.round((options.maxBytes ?? TELEGRAM_MAX_DOWNLOAD_BYTES) / (1024 * 1024));
  const images: AgentImageInput[] = [];
  const attachments: AgentAttachmentInput[] = [];
  const lines: string[] = [];
  let inlineBytes = 0;

  for (const file of collected.files) {
    let inlined = false;
    if (file.isImage && file.data && inlineBytes + file.size <= cap) {
      images.push({ data: file.data.toString("base64"), mimeType: file.mimeType });
      inlineBytes += file.size;
      inlined = true;
    } else {
      attachments.push({
        type: "uploaded_file",
        id: `telegram-${file.ref.fileUniqueId ?? randomUUID()}`,
        fileName: path.basename(file.path),
        mimeType: file.mimeType,
        size: file.size,
        path: file.path,
      });
    }
    const label = file.quoted ? "Pièce jointe du message cité" : file.isImage ? "Image reçue" : "Fichier reçu";
    const note = file.isImage && !inlined ? " — non jointe en ligne (trop lourde), lis le fichier" : "";
    lines.push(`[${label} : ${file.displayName} (${file.mimeType}, ${formatFileSize(file.size)}) → ${file.path}${note}]`);
  }
  for (const failure of collected.failures) {
    const why = failure.reason === "too_large" ? `trop volumineux, max ${maxMb} Mo` : "échec du téléchargement";
    lines.push(`[Fichier non reçu : ${failure.displayName} (${why})]`);
  }
  return { promptBlock: lines.join("\n"), images, attachments };
}

export interface MediaGroupBufferOptions<T> {
  quietMs?: number;
  maxItems?: number;
  onFlush: (key: string, items: T[]) => void;
}

/**
 * Coalesces Telegram album items (same `media_group_id`, delivered as separate updates a few
 * hundred ms apart) into one batch, flushed after a quiet window or once `maxItems` arrive.
 */
export class MediaGroupBuffer<T> {
  private readonly quietMs: number;
  private readonly maxItems: number;
  private readonly onFlush: (key: string, items: T[]) => void;
  private readonly entries = new Map<string, { items: T[]; timer: ReturnType<typeof setTimeout> }>();

  constructor(options: MediaGroupBufferOptions<T>) {
    this.quietMs = options.quietMs ?? MEDIA_GROUP_QUIET_MS;
    this.maxItems = options.maxItems ?? MEDIA_GROUP_MAX_ITEMS;
    this.onFlush = options.onFlush;
  }

  get size(): number {
    return this.entries.size;
  }

  add(key: string, item: T): void {
    const existing = this.entries.get(key);
    if (existing) clearTimeout(existing.timer);
    const items = existing ? [...existing.items, item] : [item];
    if (items.length >= this.maxItems) {
      this.entries.delete(key);
      this.onFlush(key, items);
      return;
    }
    const timer = setTimeout(() => this.flush(key), this.quietMs);
    this.entries.set(key, { items, timer });
  }

  flush(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(key);
    this.onFlush(key, entry.items);
  }

  /** Drops every pending batch and cancels its timer without flushing. */
  clear(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
    this.entries.clear();
  }
}
