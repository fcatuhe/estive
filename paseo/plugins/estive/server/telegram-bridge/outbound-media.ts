import { constants, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { expandHome, isPathWithin } from "../agent-airial/airial.ts";
import { classifyFileKind, fileBasename, guessContentType, hrefToLocalPath, mediaTargetLabel } from "./links.ts";
import type { RichMediaRef, RichMediaResolution, TelegramRichBlock, TelegramRichMediaBlock } from "./rich.ts";

export const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const TELEGRAM_DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;
export const TELEGRAM_RICH_MAX_MEDIA = 50;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const TELEGRAM_CAPTION_MAX_CHARS = 1024;

/**
 * Credential / config directories that must never be uploaded even when they happen to live inside
 * the route workspace (e.g. an airial `$HOME` that doubles as the workspace).
 */
const FORBIDDEN_RELATIVE_PREFIXES = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".paseo",
  ".config",
  ".password-store",
  ".local/share/keyrings",
  ".netrc",
  ".git-credentials",
  ".env",
] as const;

export interface SafeWorkspaceFile {
  /** Canonical (symlink-free) absolute path, guaranteed inside the workspace root at validation time. */
  path: string;
  size: number;
  filename: string;
}

export interface WorkspaceFileOptions {
  homeDir?: string;
  maxBytes?: number;
}

/**
 * Canonicalizes the route workspace (`~` expanded, symlinks resolved). Returns `null` when the
 * workspace is missing, not a directory, relative, or the filesystem root.
 */
export function resolveWorkspaceRoot(workspaceCwd: string | undefined | null, homeDir: string = homedir()): string | null {
  const trimmed = workspaceCwd?.trim();
  if (!trimmed) return null;
  const expanded = trimmed === "~" || trimmed.startsWith("~/") ? expandHome(trimmed, homeDir) : trimmed;
  if (!isAbsolute(expanded)) return null;
  try {
    const real = realpathSync(expanded);
    if (real === "/" || !statSync(real).isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

function hasForbiddenSegment(relPath: string): boolean {
  const normalized = relPath.split(sep).join("/");
  return FORBIDDEN_RELATIVE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

function validateCandidate(candidate: string, root: string, homeDir: string, maxBytes: number): SafeWorkspaceFile | null {
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isPathWithin(real, root, homeDir, realpathSync)) return null;
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || hasForbiddenSegment(rel)) return null;
  try {
    const st = statSync(real);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    return { path: real, size: st.size, filename: basename(real) };
  } catch {
    return null;
  }
}

function resolveWithinRoot(localPath: string, root: string, homeDir: string, maxBytes: number): SafeWorkspaceFile | null {
  const candidates: string[] = [];
  if (localPath === "~" || localPath.startsWith("~/")) {
    const rest = localPath === "~" ? "" : localPath.slice(2);
    // Inside an agent-airial sandbox `$HOME` *is* the workspace; outside it, it's the host home.
    candidates.push(resolve(root, rest), resolve(homeDir, rest));
  } else if (isAbsolute(localPath)) {
    candidates.push(resolve(localPath));
  } else {
    candidates.push(resolve(root, localPath));
  }
  for (const candidate of candidates) {
    const ok = validateCandidate(candidate, root, homeDir, maxBytes);
    if (ok) return ok;
  }
  return null;
}

/**
 * Resolves a `file://` URL, absolute, `~/…`, or workspace-relative path to a regular file that is
 * strictly inside `workspaceCwd` after symlink canonicalization. Rejects traversal, escaping symlinks,
 * directories / special files, missing or empty files, credential directories, and files above
 * `maxBytes`. Never throws.
 */
export function resolveSafeWorkspaceFile(
  target: string,
  workspaceCwd: string | undefined | null,
  options: WorkspaceFileOptions = {},
): SafeWorkspaceFile | null {
  const homeDir = options.homeDir ?? homedir();
  const root = resolveWorkspaceRoot(workspaceCwd, homeDir);
  if (!root) return null;
  const localPath = hrefToLocalPath(target);
  if (!localPath) return null;
  return resolveWithinRoot(localPath, root, homeDir, options.maxBytes ?? TELEGRAM_DOCUMENT_MAX_BYTES);
}

/**
 * Reads a previously validated workspace file with `O_NOFOLLOW`, verifying it is still a regular
 * file within `root` and `maxBytes`.
 */
export async function readSafeWorkspaceFile(
  file: SafeWorkspaceFile,
  root: string,
  maxBytes: number,
  homeDir: string = homedir(),
): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!isPathWithin(realpathSync(file.path), root, homeDir, realpathSync)) return null;
    handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const data = await handle.readFile();
    if (data.length === 0 || data.length > maxBytes) return null;
    return data;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export type OutboundMediaKind = "photo" | "animation" | "document";

export interface OutboundMediaItem {
  kind: OutboundMediaKind;
  /** Dedup key: canonical local path or remote URL. */
  key: string;
  filename: string;
  contentType: string;
  caption?: string;
  url?: string;
  file?: SafeWorkspaceFile;
  /** Multipart field name referenced as `attach://<attachName>` (local files only). */
  attachName?: string;
}

export interface TelegramUploadFile {
  filename: string;
  data: Buffer;
  contentType?: string;
}

export interface TelegramUploadAttachment extends TelegramUploadFile {
  attachName: string;
}

export interface OutboundMediaCollectorOptions {
  workspaceCwd?: string | null;
  homeDir?: string;
  maxItems?: number;
  maxTotalBytes?: number;
}

function clipCaption(caption: string | undefined): string | undefined {
  const clean = caption?.trim();
  if (!clean) return undefined;
  return clean.length > TELEGRAM_CAPTION_MAX_CHARS ? `${clean.slice(0, TELEGRAM_CAPTION_MAX_CHARS - 1)}…` : clean;
}

/**
 * Collects outbound photos / animations / documents referenced by a reply (Markdown images,
 * `file://` links to images or deliverables, and `MEDIA:` directives), enforcing the workspace
 * security boundary, deduplicating by canonical path, and assigning `attach://` names.
 */
export class OutboundMediaCollector {
  readonly items: OutboundMediaItem[] = [];
  readonly root: string | null;
  private readonly homeDir: string;
  private readonly maxItems: number;
  private readonly maxTotalBytes: number;
  private readonly byKey = new Map<string, OutboundMediaItem>();
  private readonly byAttachName = new Map<string, OutboundMediaItem>();
  private totalBytes = 0;

  constructor(options: OutboundMediaCollectorOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.root = resolveWorkspaceRoot(options.workspaceCwd, this.homeDir);
    this.maxItems = options.maxItems ?? TELEGRAM_RICH_MAX_MEDIA;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  }

  resolve(ref: RichMediaRef): RichMediaResolution {
    const target = ref.src.trim().replace(/^<(.+)>$/s, "$1");
    if (!target) return { status: "rejected" };
    const item = /^https?:\/\//i.test(target) ? this.resolveRemote(target, ref) : this.resolveLocal(target, ref);
    if (item === "duplicate") return { status: "duplicate" };
    if (!item) return { status: "rejected" };
    return { status: "attached", block: this.toRichBlock(item) };
  }

  private resolveRemote(url: string, ref: RichMediaRef): OutboundMediaItem | "duplicate" | null {
    // Plain web links stay links; only explicit images and MEDIA: directives become media, and only over HTTPS.
    if (ref.origin === "link" || !/^https:\/\//i.test(url)) return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (this.byKey.has(parsed.href)) return "duplicate";
    if (this.items.length >= this.maxItems) return null;
    const fileKind = classifyFileKind(parsed.pathname);
    const kind: OutboundMediaKind =
      fileKind === "animation"
        ? "animation"
        : fileKind === "photo" || (ref.origin === "image" && fileKind === "other")
          ? "photo"
          : "document";
    return this.register({
      kind,
      key: parsed.href,
      filename: mediaTargetLabel(parsed.href),
      contentType: guessContentType(parsed.pathname),
      caption: clipCaption(ref.caption),
      url: parsed.href,
    });
  }

  private resolveLocal(target: string, ref: RichMediaRef): OutboundMediaItem | "duplicate" | null {
    if (!this.root) return null;
    const localPath = hrefToLocalPath(target);
    if (!localPath) return null;
    const fileKind = classifyFileKind(localPath);
    // Inline code/markdown/text references stay clean inline labels: never spam them as attachments.
    if (ref.origin === "link" && fileKind === "other") return null;
    const file = resolveWithinRoot(localPath, this.root, this.homeDir, TELEGRAM_DOCUMENT_MAX_BYTES);
    if (!file) return null;
    if (this.byKey.has(file.path)) return "duplicate";
    if (this.items.length >= this.maxItems || this.totalBytes + file.size > this.maxTotalBytes) return null;
    const kind: OutboundMediaKind =
      fileKind === "photo" && file.size <= TELEGRAM_PHOTO_MAX_BYTES ? "photo" : fileKind === "animation" ? "animation" : "document";
    this.totalBytes += file.size;
    return this.register({
      kind,
      key: file.path,
      filename: fileBasename(localPath) || file.filename,
      contentType: guessContentType(file.path),
      caption: clipCaption(ref.caption),
      file,
      attachName: `file${this.items.length}`,
    });
  }

  private register(item: OutboundMediaItem): OutboundMediaItem {
    this.items.push(item);
    this.byKey.set(item.key, item);
    if (item.attachName) this.byAttachName.set(item.attachName, item);
    return item;
  }

  /** Media reference used inside rich blocks: `attach://<name>` for uploads, the URL otherwise. */
  mediaRef(item: OutboundMediaItem): string {
    return item.attachName ? `attach://${item.attachName}` : (item.url ?? "");
  }

  itemForMediaRef(ref: string): OutboundMediaItem | undefined {
    return ref.startsWith("attach://") ? this.byAttachName.get(ref.slice("attach://".length)) : this.byKey.get(ref);
  }

  toRichBlock(item: OutboundMediaItem): TelegramRichMediaBlock {
    const media = this.mediaRef(item);
    const caption = item.caption ? { caption: { text: item.caption } } : {};
    switch (item.kind) {
      case "photo":
        return { type: "photo", photo: { type: "photo", media }, ...caption };
      case "animation":
        return { type: "animation", animation: { type: "animation", media }, ...caption };
      case "document":
        return { type: "document", document: { type: "document", media }, ...caption };
    }
  }

  /** Loads a local item's bytes (re-validated) or returns its HTTPS URL; `null` when unavailable. */
  async loadPayload(item: OutboundMediaItem): Promise<TelegramUploadFile | string | null> {
    if (item.url) return item.url;
    if (!item.file || !this.root) return null;
    const data = await readSafeWorkspaceFile(item.file, this.root, TELEGRAM_DOCUMENT_MAX_BYTES, this.homeDir);
    if (!data) return null;
    return { filename: item.filename, data, contentType: item.contentType };
  }

  /** Loads multipart attachments for the given `attach://` names, reporting names that failed to load. */
  async loadAttachments(names: Iterable<string>): Promise<{ attachments: TelegramUploadAttachment[]; failed: Set<string> }> {
    const attachments: TelegramUploadAttachment[] = [];
    const failed = new Set<string>();
    for (const name of new Set(names)) {
      const item = this.byAttachName.get(name);
      const payload = item ? await this.loadPayload(item) : null;
      if (!payload || typeof payload === "string") {
        failed.add(name);
        continue;
      }
      attachments.push({ attachName: name, ...payload });
    }
    return { attachments, failed };
  }
}

/** Lists every media reference (`attach://…` or URL) used by rich blocks, in order. */
export function collectRichMediaRefs(blocks: readonly TelegramRichBlock[]): string[] {
  const refs: string[] = [];
  const visit = (block: TelegramRichBlock) => {
    switch (block.type) {
      case "photo":
        refs.push(block.photo.media);
        break;
      case "animation":
        refs.push(block.animation.media);
        break;
      case "document":
        refs.push(block.document.media);
        break;
      case "collage":
        for (const child of block.blocks) visit(child);
        break;
      default:
        break;
    }
  };
  for (const block of blocks) visit(block);
  return refs;
}

export function collectRichAttachNames(blocks: readonly TelegramRichBlock[]): string[] {
  return collectRichMediaRefs(blocks)
    .filter((ref) => ref.startsWith("attach://"))
    .map((ref) => ref.slice("attach://".length));
}

/** Drops media blocks whose `attach://` name is not available (collapsing collages that shrink). */
export function pruneRichMediaBlocks(
  blocks: readonly TelegramRichBlock[],
  isAvailable: (attachName: string) => boolean,
): TelegramRichBlock[] {
  const keepMedia = (media: string) => !media.startsWith("attach://") || isAvailable(media.slice("attach://".length));
  const out: TelegramRichBlock[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "photo":
        if (keepMedia(block.photo.media)) out.push(block);
        break;
      case "animation":
        if (keepMedia(block.animation.media)) out.push(block);
        break;
      case "document":
        if (keepMedia(block.document.media)) out.push(block);
        break;
      case "collage": {
        const children = pruneRichMediaBlocks(block.blocks, isAvailable);
        if (children.length >= 2) out.push({ ...block, blocks: children });
        else out.push(...children);
        break;
      }
      default:
        out.push(block);
    }
  }
  return out;
}
