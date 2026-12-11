/**
 * Pure (filesystem-free) helpers for cleaning file links and bare file references in outbound
 * Telegram replies, plus classification of local file references into photos / animations /
 * deliverable documents.
 */

/**
 * File extensions that collide with real TLDs (so Telegram would auto-linkify `MEMORY.md` or
 * `format.ts` into bogus `http://...` links). Pure web-domain TLDs like `.dev`, `.ai`, `.io`,
 * `.app`, `.so`, `.cc` are intentionally excluded from bare-name matching so real bare domains
 * (`azade.dev`, `claude.ai`, `notion.so`) stay clickable; path-qualified refs (`lib/foo.so`,
 * `./main.cc`) are still wrapped.
 */
export const TLD_COLLIDING_FILE_EXTENSIONS = [
  "md",
  "ts",
  "tsx",
  "py",
  "sh",
  "go",
  "rs",
  "rb",
  "pl",
  "zip",
  "pdf",
  "cs",
  "php",
  "tf",
  "mov",
] as const;

const PATH_QUALIFIED_TLD_EXTENSIONS = ["so", "io", "cc"] as const;

const FILE_EXT_ALTERNATION = [...TLD_COLLIDING_FILE_EXTENSIONS].sort((a, b) => b.length - a.length).join("|");
const PATH_ONLY_EXT_ALTERNATION = [...PATH_QUALIFIED_TLD_EXTENSIONS].sort((a, b) => b.length - a.length).join("|");

/**
 * Matches a bare file reference ending in a TLD-colliding extension (or a path-qualified `.so`/`.io`/`.cc`).
 * The leading group must be a non-path character (so URL tails and emails never match), and the
 * trailing lookahead rejects longer extensions (`notes.md.bak`, `report.pdfx`).
 */
const BARE_FILE_REF_RE = new RegExp(
  `(^|[^\\p{L}\\p{N}_./~@:\\\\-])((?:(?:~/|\\.{1,2}/|/)?[\\p{L}\\p{N}_.~/-]*[\\p{L}\\p{N}_-]\\.(?:${FILE_EXT_ALTERNATION}))|(?:(?:~/|\\.{1,2}/|/|[\\p{L}\\p{N}_.-]+/)[\\p{L}\\p{N}_.~/-]*[\\p{L}\\p{N}_-]\\.(?:${PATH_ONLY_EXT_ALTERNATION})))(?=$|[^\\p{L}\\p{N}_./-]|\\.(?![\\p{L}\\p{N}_]))`,
  "gu",
);

export const MD_IMAGE_RE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+"[^"\n]*")?\s*\)/g;
export const MD_LINK_RE = /\[([^\]\n]+)\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+"[^"\n]*")?\s*\)/g;
export const BARE_FILE_URL_RE = /(^|[\s([{])(file:\/\/[^\s)\]}<>]+)/g;

export function stripAngleBrackets(target: string): string {
  const trimmed = target.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1).trim() : trimmed;
}

export interface BareFileSegment {
  text: string;
  isFile: boolean;
}

/**
 * Splits plain text into segments, flagging bare file references with TLD-colliding extensions that
 * Telegram would otherwise auto-linkify. URLs, `www.` hosts, and emails are left untouched.
 */
export function splitBareFileReferences(text: string): BareFileSegment[] {
  if (!text) return [];
  const segments: BareFileSegment[] = [];
  let cursor = 0;
  BARE_FILE_REF_RE.lastIndex = 0;
  for (let m = BARE_FILE_REF_RE.exec(text); m !== null; m = BARE_FILE_REF_RE.exec(text)) {
    const lead = m[1] ?? "";
    const ref = m[2] ?? "";
    const start = m.index + lead.length;
    if (/^www\./i.test(ref) || isInsideUrlToken(text, start)) continue;
    if (start > cursor) segments.push({ text: text.slice(cursor, start), isFile: false });
    segments.push({ text: ref, isFile: true });
    cursor = start + ref.length;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), isFile: false });
  return segments;
}

function isInsideUrlToken(text: string, index: number): boolean {
  // Walk back to the start of the whitespace-delimited token and check for a URL scheme.
  let start = index;
  while (start > 0 && !/\s/.test(text[start - 1] ?? "")) start -= 1;
  const token = text.slice(start, index);
  return /[a-z][a-z0-9+.-]*:\/\//i.test(token) || /^www\./i.test(token);
}

const SUPPORTED_LINK_URL_RE = /^(?:https?:\/\/|tg:\/\/|mailto:|tel:)/i;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/** True for link targets Telegram accepts in `<a href>` / rich `url` nodes. */
export function isSupportedLinkUrl(href: string): boolean {
  return SUPPORTED_LINK_URL_RE.test(href.trim());
}

/**
 * Extracts a GitHub-style line anchor (`#L10`, `#L10-L20`, `#L10C2-L20C5`) as a compact `:10` /
 * `:10-20` suffix, or `null` when the href has no line anchor.
 */
export function extractLineAnchor(href: string): string | null {
  const m = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(href.trim());
  if (!m) return null;
  return m[2] && m[2] !== m[1] ? `:${m[1]}-${m[2]}` : `:${m[1]}`;
}

/**
 * Formats the clean inline label for a collapsed file / unsupported-scheme link, appending the line
 * anchor (`format.ts:10-20`) unless the label already carries it.
 */
export function formatFileLinkLabel(label: string, href: string): string {
  const clean = label.trim();
  const anchor = extractLineAnchor(href);
  if (!anchor) return clean;
  if (clean.endsWith(anchor) || /:\d+(?:-\d+)?$/.test(clean) || /#L\d+/i.test(clean)) return clean;
  return `${clean}${anchor}`;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Converts a link/image target into a local filesystem path (still unresolved and unvalidated):
 * `file://` URLs are URI-decoded with `?query` / `#fragment` stripped; absolute, `~/…`, and relative
 * paths are returned decoded. Returns `null` for web URLs, other URI schemes, and pure `#anchors`.
 */
export function hrefToLocalPath(href: string): string | null {
  let raw = href.trim();
  if (raw.startsWith("<") && raw.endsWith(">")) raw = raw.slice(1, -1).trim();
  if (!raw || raw.startsWith("#")) return null;

  if (/^file:/i.test(raw)) {
    let rest = raw.replace(/^file:/i, "");
    rest = rest.replace(/[?#].*$/s, "");
    if (rest.startsWith("//")) {
      const afterSlashes = rest.slice(2);
      const slashIdx = afterSlashes.indexOf("/");
      const host = slashIdx === -1 ? afterSlashes : afterSlashes.slice(0, slashIdx);
      if (host !== "" && host.toLowerCase() !== "localhost") return null;
      rest = slashIdx === -1 ? "/" : afterSlashes.slice(slashIdx);
    }
    const decoded = safeDecodeURIComponent(rest);
    if (!decoded || decoded.includes("\0")) return null;
    return decoded;
  }

  if (URI_SCHEME_RE.test(raw)) return null;
  const withoutAnchor = raw.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "").replace(/\?.*$/s, "");
  const decoded = safeDecodeURIComponent(withoutAnchor);
  if (!decoded || decoded.includes("\0")) return null;
  return decoded;
}

export function fileBasename(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

export type LocalFileKind = "photo" | "animation" | "deliverable" | "other";

const PHOTO_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "bmp"]);
const ANIMATION_EXTENSIONS = new Set(["gif"]);
const DELIVERABLE_EXTENSIONS = new Set([
  "pdf",
  "mp3",
  "ogg",
  "oga",
  "opus",
  "m4a",
  "wav",
  "flac",
  "aac",
  "mp4",
  "mov",
  "webm",
  "mkv",
  "avi",
  "zip",
  "tgz",
  "tar",
  "7z",
  "gz",
  "docx",
  "xlsx",
  "pptx",
  "doc",
  "xls",
  "ppt",
  "odt",
  "ods",
  "odp",
  "epub",
]);

export function fileExtension(path: string): string {
  const base = fileBasename(path).toLowerCase();
  if (base.endsWith(".tar.gz")) return "tar.gz";
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1);
}

/** Classifies a path (or URL pathname) by extension. */
export function classifyFileKind(path: string): LocalFileKind {
  const ext = fileExtension(path.replace(/[?#].*$/s, ""));
  if (PHOTO_EXTENSIONS.has(ext)) return "photo";
  if (ANIMATION_EXTENSIONS.has(ext)) return "animation";
  if (ext === "tar.gz" || DELIVERABLE_EXTENSIONS.has(ext)) return "deliverable";
  return "other";
}

const CONTENT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  m4a: "audio/mp4",
  wav: "audio/wav",
  flac: "audio/flac",
  aac: "audio/aac",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  zip: "application/zip",
  "tar.gz": "application/gzip",
  tgz: "application/gzip",
  gz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  epub: "application/epub+zip",
  json: "application/json",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  html: "text/html",
};

const MIME_TO_EXTENSION: Record<string, string> = {};
for (const [ext, mime] of Object.entries(CONTENT_TYPES)) {
  if (!(mime in MIME_TO_EXTENSION)) {
    MIME_TO_EXTENSION[mime] = ext === "tar.gz" ? ".gz" : `.${ext}`;
  }
}

export function guessContentType(path: string): string {
  return CONTENT_TYPES[fileExtension(path)] ?? "application/octet-stream";
}

export function extensionForMime(mimeType?: string | null): string | undefined {
  return mimeType ? MIME_TO_EXTENSION[mimeType.toLowerCase()] : undefined;
}

/** Fast pre-filter: true when text may contain outbound media syntax (`![]()`, `file://`, `MEDIA:`). */
export function hasPotentialOutboundMedia(input: string): boolean {
  return input.includes("![") || /file:/i.test(input) || /^[ \t]*MEDIA:/m.test(input);
}

const MEDIA_DIRECTIVE_RE = /^\s*MEDIA:\s*(.+?)\s*$/;

/**
 * Parses an explicit `MEDIA: <path-or-url>` directive line, stripping optional backticks, quotes, or
 * angle brackets around the target. Returns `null` for non-directive lines.
 */
export function parseMediaDirective(line: string): string | null {
  const m = MEDIA_DIRECTIVE_RE.exec(line);
  if (!m) return null;
  let target = m[1] ?? "";
  for (const [open, close] of [
    ["`", "`"],
    ['"', '"'],
    ["'", "'"],
    ["<", ">"],
  ] as const) {
    if (target.length >= 2 && target.startsWith(open) && target.endsWith(close)) {
      target = target.slice(1, -1).trim();
    }
  }
  return target.length > 0 ? target : null;
}

/** Display label for a link/image/directive target: basename of the local path or URL pathname. */
export function mediaTargetLabel(target: string): string {
  if (/^https?:\/\//i.test(target)) {
    try {
      const name = fileBasename(new URL(target).pathname);
      return name ? safeDecodeURIComponent(name) : target;
    } catch {
      return target;
    }
  }
  const local = hrefToLocalPath(target);
  return local ? fileBasename(local) || local : target;
}
