import {
  BARE_FILE_URL_RE,
  MD_IMAGE_RE,
  MD_LINK_RE,
  fileBasename,
  formatFileLinkLabel,
  hrefToLocalPath,
  isSupportedLinkUrl,
  mediaTargetLabel,
  parseMediaDirective,
  splitBareFileReferences,
  stripAngleBrackets,
} from "./links.ts";

export type TelegramRichTextStyle = "bold" | "italic" | "strikethrough" | "underline" | "code";

export type TelegramRichTextNode =
  | string
  | { type: TelegramRichTextStyle; text: TelegramRichText }
  | { type: "url"; text: TelegramRichText; url: string };

export type TelegramRichText = TelegramRichTextNode | TelegramRichTextNode[];

export interface TelegramRichTableCell {
  is_header?: boolean;
  align?: "left" | "center" | "right";
  valign?: "top" | "middle" | "bottom";
  text?: TelegramRichText;
}

export interface TelegramRichCaption {
  text: TelegramRichText;
}

/** Bot API 10.5 `InputRichBlockPhoto` / `InputRichBlockAnimation` / `InputRichBlockDocument`. */
export type TelegramRichMediaBlock =
  | { type: "photo"; photo: { type: "photo"; media: string }; caption?: TelegramRichCaption }
  | { type: "animation"; animation: { type: "animation"; media: string }; caption?: TelegramRichCaption }
  | { type: "document"; document: { type: "document"; media: string }; caption?: TelegramRichCaption };

export type TelegramRichBlock =
  | TelegramRichMediaBlock
  | { type: "collage"; blocks: TelegramRichBlock[]; caption?: TelegramRichCaption }
  | { type: "paragraph"; text: TelegramRichText }
  | { type: "heading"; size: 1 | 2 | 3 | 4 | 5 | 6; text: TelegramRichText }
  | { type: "pre"; text: string; language?: string }
  | { type: "blockquote"; blocks: TelegramRichBlock[] }
  | { type: "list"; items: Array<{ blocks: TelegramRichBlock[]; value?: number }> }
  | {
      type: "table";
      cells: TelegramRichTableCell[][];
      is_bordered: boolean;
      is_striped: boolean;
    };

export interface TelegramRichMessage {
  blocks: TelegramRichBlock[];
  skip_entity_detection?: boolean;
}

export type RichMediaOrigin = "image" | "link" | "directive";

/** A media reference found while parsing Markdown: `![alt](src)`, `[label](file://…)`, or `MEDIA: src`. */
export interface RichMediaRef {
  src: string;
  origin: RichMediaOrigin;
  caption?: string;
}

export type RichMediaResolution = { status: "attached"; block: TelegramRichMediaBlock } | { status: "duplicate" } | { status: "rejected" };

export type RichMediaResolver = (ref: RichMediaRef) => RichMediaResolution;

export interface MarkdownToRichBlocksOptions {
  /** Resolves media references into photo/animation/document blocks (omitted: media degrade to clean text). */
  resolveMedia?: RichMediaResolver;
  /** Max photos per collage when grouping consecutive photos (default 10). */
  collageMaxItems?: number;
}

export interface InlineContext {
  resolveMedia?: RichMediaResolver;
  /** Media blocks discovered inline, flushed right after the enclosing top-level block. */
  pending: TelegramRichBlock[];
  /** Wrap bare TLD-colliding filenames in `code` nodes to defeat Telegram auto-linkification. */
  wrapFiles: boolean;
}

const TELEGRAM_RICH_TABLE_MAX_COLUMNS = 20;
const TELEGRAM_RICH_DEFAULT_MAX_CHARS = 30_000;
const TELEGRAM_RICH_DEFAULT_MAX_BLOCKS = 450;
const TELEGRAM_RICH_DEFAULT_MAX_MEDIA = 50;
const TELEGRAM_RICH_COLLAGE_MAX_ITEMS = 10;
const TELEGRAM_RICH_MAX_INLINE_DEPTH = 8;
const TELEGRAM_RICH_EMAIL_RE =
  /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+/iu;

const FENCE_OPEN_RE = /^```([a-zA-Z0-9_+-]*)\s*$/;
const FENCE_CLOSE_RE = /^```\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR_RE = /^\s*(?:[-*_]\s*){3,}$/;
const BLOCKQUOTE_RE = /^>\s?(.*)$/;
const UNORDERED_LIST_RE = /^\s*[-*+]\s+(.+)$/;
const ORDERED_LIST_RE = /^\s*(\d+)[.)]\s+(.+)$/;

interface ParsedTable {
  headers: string[];
  alignments: Array<"left" | "center" | "right">;
  rows: string[][];
  endIndex: number;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let inCode = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && !inCode && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseSeparatorRow(line: string): Array<"left" | "center" | "right"> | null {
  if (!line.includes("|") || !line.includes("-")) return null;
  const rawCells = splitTableRow(line);
  if (rawCells.length === 0) return null;

  const alignments: Array<"left" | "center" | "right"> = [];
  for (const raw of rawCells) {
    const cell = raw.trim();
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) {
      alignments.push("center");
    } else if (cell.endsWith(":")) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function parseMarkdownTableAt(lines: readonly string[], startIndex: number): ParsedTable | null {
  if (startIndex + 1 >= lines.length) return null;
  const headerLine = lines[startIndex];
  const sepLine = lines[startIndex + 1];
  if (!headerLine.includes("|")) return null;

  const alignments = parseSeparatorRow(sepLine);
  if (!alignments) return null;

  const headers = splitTableRow(headerLine);
  if (headers.length !== alignments.length || headers.every((h) => h.length === 0)) return null;

  const rows: string[][] = [];
  let idx = startIndex + 2;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line.trim().length === 0) break;
    if (FENCE_OPEN_RE.test(line) || HEADING_RE.test(line) || BLOCKQUOTE_RE.test(line) || HR_RE.test(line)) break;
    if (!line.includes("|")) break;
    rows.push(splitTableRow(line));
    idx += 1;
  }

  return {
    headers,
    alignments,
    rows,
    endIndex: idx,
  };
}

/**
 * Returns true if the Markdown text contains at least one GFM pipe table outside fenced code blocks.
 */
export function hasMarkdownTable(input: string): boolean {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      if (FENCE_CLOSE_RE.test(line)) inFence = false;
      continue;
    }
    if (FENCE_OPEN_RE.test(line)) {
      inFence = true;
      continue;
    }
    if (parseMarkdownTableAt(lines, i)) return true;
  }
  return false;
}

function renderAlignedAsciiTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const colCount = Math.max(headers.length, ...rows.map((r) => r.length));
  const allRows: string[][] = [
    Array.from({ length: colCount }, (_, i) => headers[i] ?? ""),
    ...rows.map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? "")),
  ];
  const widths = Array.from({ length: colCount }, (_, col) => Math.max(3, ...allRows.map((row) => Array.from(row[col] ?? "").length)));
  const formatRow = (row: readonly string[]) =>
    `| ${widths.map((w, col) => `${row[col] ?? ""}${" ".repeat(Math.max(0, w - Array.from(row[col] ?? "").length))}`).join(" | ")} |`;
  const divider = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;
  return [formatRow(allRows[0]), divider, ...allRows.slice(1).map(formatRow)].join("\n");
}

/**
 * Flattens inline Markdown images and links for monospace contexts (ASCII tables): images become
 * their alt text / basename, `file://` and unsupported links collapse to `label:10-20`, and web links
 * become `label (url)`.
 */
export function cleanInlineMarkdownForPlainText(text: string): string {
  return text
    .replace(MD_IMAGE_RE, (_m, alt: string, src: string) => {
      return alt.trim() || mediaTargetLabel(stripAngleBrackets(src));
    })
    .replace(MD_LINK_RE, (_m, label: string, rawHref: string) => {
      const href = stripAngleBrackets(rawHref);
      const cleanLabel = label.replace(/`/g, "").trim();
      if (isSupportedLinkUrl(href)) return cleanLabel === href ? href : `${cleanLabel} (${href})`;
      return formatFileLinkLabel(cleanLabel || fileBasename(hrefToLocalPath(href) ?? href), href);
    });
}

/**
 * Replaces GFM pipe tables outside fenced code blocks with aligned monospace code blocks.
 * Used as a readable fallback when `sendRichMessage` is unavailable or rejected.
 */
export function convertMarkdownTablesToCodeBlocks(input: string): string {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (inFence) {
      out.push(line);
      if (FENCE_CLOSE_RE.test(line)) inFence = false;
      i += 1;
      continue;
    }
    if (FENCE_OPEN_RE.test(line)) {
      inFence = true;
      out.push(line);
      i += 1;
      continue;
    }
    const table = parseMarkdownTableAt(lines, i);
    if (table) {
      out.push("```");
      out.push(
        renderAlignedAsciiTable(
          table.headers.map(cleanInlineMarkdownForPlainText),
          table.rows.map((r) => r.map(cleanInlineMarkdownForPlainText)),
        ),
      );
      out.push("```");
      i = table.endIndex;
      continue;
    }
    out.push(line);
    i += 1;
  }

  return out.join("\n");
}

function normalizeRichText(nodes: readonly TelegramRichText[]): TelegramRichText {
  const flat: TelegramRichTextNode[] = [];
  const pushValue = (value: TelegramRichText) => {
    if (Array.isArray(value)) {
      for (const item of value) pushValue(item);
      return;
    }
    if (typeof value === "string") {
      if (value.length === 0) return;
      const last = flat.at(-1);
      if (typeof last === "string") {
        flat[flat.length - 1] = last + value;
      } else {
        flat.push(value);
      }
      return;
    }
    if (value.text === "" || (Array.isArray(value.text) && value.text.length === 0)) return;
    flat.push(value);
  };

  for (const node of nodes) {
    pushValue(node);
  }
  if (flat.length === 0) return "";
  if (flat.length === 1) return flat[0];
  return flat;
}

interface InlineCandidate {
  index: number;
  end: number;
  build: () => TelegramRichText;
}

function buildImageNode(alt: string, src: string, ctx: InlineContext): TelegramRichText {
  if (ctx.resolveMedia) {
    const resolution = ctx.resolveMedia({ src, origin: "image", ...(alt ? { caption: alt } : {}) });
    if (resolution.status === "attached") {
      ctx.pending.push(resolution.block);
      return "";
    }
    if (resolution.status === "duplicate") return "";
  }
  const label = alt || mediaTargetLabel(src);
  if (/^https?:\/\//i.test(src)) return { type: "url", text: label, url: src };
  return { type: "code", text: label };
}

function buildLinkNode(label: string, href: string, depth: number, ctx: InlineContext): TelegramRichText {
  if (isSupportedLinkUrl(href)) {
    return { type: "url", text: parseInlineRichText(label, depth + 1, { ...ctx, wrapFiles: false }), url: href };
  }
  // file://, relative, and unsupported schemes collapse into a clean inline code label.
  const plainLabel = richTextToPlainString(parseInlineRichText(label, depth + 1, { pending: [], wrapFiles: false })).trim();
  if (ctx.resolveMedia && hrefToLocalPath(href) !== null) {
    const resolution = ctx.resolveMedia({ src: href, origin: "link" });
    if (resolution.status === "attached") ctx.pending.push(resolution.block);
  }
  return { type: "code", text: formatFileLinkLabel(plainLabel || mediaTargetLabel(href), href) };
}

function findInlineToken(text: string, from: number, depth: number, ctx: InlineContext): InlineCandidate | null {
  let best: InlineCandidate | null = null;

  const consider = (candidate: InlineCandidate | null) => {
    if (!candidate) return;
    if (!best || candidate.index < best.index) {
      best = candidate;
    }
  };

  // Inline code: `code`
  const codeMatch = /`([^`\n]+)`/g;
  codeMatch.lastIndex = from;
  const cm = codeMatch.exec(text);
  if (cm) {
    const code = cm[1];
    consider({ index: cm.index, end: cm.index + cm[0].length, build: () => ({ type: "code", text: code }) });
  }

  // Image: ![alt](src)
  MD_IMAGE_RE.lastIndex = from;
  const imgm = MD_IMAGE_RE.exec(text);
  if (imgm) {
    const alt = imgm[1].trim();
    const src = stripAngleBrackets(imgm[2]);
    consider({ index: imgm.index, end: imgm.index + imgm[0].length, build: () => buildImageNode(alt, src, ctx) });
  }

  // Link: [label](url)
  MD_LINK_RE.lastIndex = from;
  const lm = MD_LINK_RE.exec(text);
  if (lm) {
    const label = lm[1];
    const href = stripAngleBrackets(lm[2]);
    consider({ index: lm.index, end: lm.index + lm[0].length, build: () => buildLinkNode(label, href, depth, ctx) });
  }

  // Bold: **text**
  const boldMatch = /\*\*([^\n]+?)\*\*/g;
  boldMatch.lastIndex = from;
  const bm = boldMatch.exec(text);
  if (bm) {
    const inner = bm[1];
    consider({
      index: bm.index,
      end: bm.index + bm[0].length,
      build: () => ({ type: "bold", text: parseInlineRichText(inner, depth + 1, ctx) }),
    });
  }

  // Strikethrough: ~~text~~
  const strikeMatch = /~~([^\n]+?)~~/g;
  strikeMatch.lastIndex = from;
  const sm = strikeMatch.exec(text);
  if (sm) {
    const inner = sm[1];
    consider({
      index: sm.index,
      end: sm.index + sm[0].length,
      build: () => ({ type: "strikethrough", text: parseInlineRichText(inner, depth + 1, ctx) }),
    });
  }

  // Italic: *text* (not preceded by * or word char, not followed by *)
  const italicMatch = /(^|[^*\w])\*([^\n*]+?)\*(?!\*)/g;
  italicMatch.lastIndex = from;
  const im = italicMatch.exec(text);
  if (im) {
    const leadLen = im[1].length;
    const inner = im[2];
    consider({
      index: im.index + leadLen,
      end: im.index + im[0].length,
      build: () => ({ type: "italic", text: parseInlineRichText(inner, depth + 1, ctx) }),
    });
  }

  return best;
}

function pushPlainText(nodes: TelegramRichText[], text: string, ctx: InlineContext): void {
  if (!text) return;
  if (!ctx.wrapFiles) {
    nodes.push(text);
    return;
  }
  const pushWrapped = (segmentText: string) => {
    for (const segment of splitBareFileReferences(segmentText)) {
      nodes.push(segment.isFile ? { type: "code", text: segment.text } : segment.text);
    }
  };
  // Bare `file://` URLs in prose collapse to clean code labels (decoded path + line anchor).
  let cursor = 0;
  BARE_FILE_URL_RE.lastIndex = 0;
  for (let m = BARE_FILE_URL_RE.exec(text); m !== null; m = BARE_FILE_URL_RE.exec(text)) {
    const start = m.index + m[1].length;
    const url = m[2];
    const local = hrefToLocalPath(url);
    if (!local) continue;
    pushWrapped(text.slice(cursor, start));
    nodes.push({ type: "code", text: formatFileLinkLabel(local, url) });
    cursor = start + url.length;
  }
  pushWrapped(text.slice(cursor));
}

/**
 * Parses inline Markdown into Telegram rich text. When `ctx.resolveMedia` is set, images and
 * `file://` links to media/deliverables are resolved and queued in `ctx.pending`.
 */
export function parseInlineRichText(text: string, depth = 0, ctx: InlineContext = { pending: [], wrapFiles: true }): TelegramRichText {
  if (!text) return "";
  if (depth >= TELEGRAM_RICH_MAX_INLINE_DEPTH) return text;

  const nodes: TelegramRichText[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const match = findInlineToken(text, cursor, depth, ctx);
    if (!match) {
      pushPlainText(nodes, text.slice(cursor), ctx);
      break;
    }
    if (match.index > cursor) {
      pushPlainText(nodes, text.slice(cursor, match.index), ctx);
    }
    nodes.push(match.build());
    cursor = match.end;
  }

  return normalizeRichText(nodes);
}

function richTextToPlainString(value: TelegramRichText): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(richTextToPlainString).join("");
  return richTextToPlainString(value.text);
}

function buildTableBlock(table: ParsedTable, ctx: InlineContext): TelegramRichBlock {
  const columnCount = Math.max(table.headers.length, ...table.rows.map((r) => r.length));
  if (columnCount > TELEGRAM_RICH_TABLE_MAX_COLUMNS) {
    return {
      type: "pre",
      text: renderAlignedAsciiTable(
        table.headers.map(cleanInlineMarkdownForPlainText),
        table.rows.map((r) => r.map(cleanInlineMarkdownForPlainText)),
      ),
    };
  }

  const makeCell = (raw: string | undefined, colIndex: number, isHeader: boolean): TelegramRichTableCell => {
    const parsed = raw ? parseInlineRichText(raw, 0, ctx) : "";
    return {
      ...(isHeader ? { is_header: true } : {}),
      align: table.alignments[colIndex] ?? "left",
      valign: "middle",
      ...(parsed !== "" ? { text: parsed } : {}),
    };
  };

  const headerRow = Array.from({ length: columnCount }, (_, i) => makeCell(table.headers[i], i, true));
  const bodyRows = table.rows.map((row) => Array.from({ length: columnCount }, (_, i) => makeCell(row[i], i, false)));

  return {
    type: "table",
    cells: [headerRow, ...bodyRows],
    is_bordered: true,
    is_striped: true,
  };
}

function isBlockStart(lines: readonly string[], idx: number): boolean {
  const line = lines[idx];
  if (line.trim().length === 0) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (UNORDERED_LIST_RE.test(line) || ORDERED_LIST_RE.test(line)) return true;
  if (parseMediaDirective(line) !== null) return true;
  if (parseMarkdownTableAt(lines, idx)) return true;
  return false;
}

/**
 * Groups runs of 2+ consecutive top-level photo blocks into `collage` blocks of at most `maxItems`
 * photos each (runs are split into evenly sized batches).
 */
export function groupConsecutivePhotos(
  blocks: readonly TelegramRichBlock[],
  maxItems = TELEGRAM_RICH_COLLAGE_MAX_ITEMS,
): TelegramRichBlock[] {
  const out: TelegramRichBlock[] = [];
  let run: TelegramRichBlock[] = [];
  const flushRun = () => {
    if (run.length < 2) {
      out.push(...run);
    } else {
      const batchCount = Math.ceil(run.length / Math.max(2, maxItems));
      const batchSize = Math.ceil(run.length / batchCount);
      for (let offset = 0; offset < run.length; offset += batchSize) {
        const batch = run.slice(offset, offset + batchSize);
        out.push(batch.length >= 2 ? { type: "collage", blocks: batch } : batch[0]);
      }
    }
    run = [];
  };
  for (const block of blocks) {
    if (block.type === "photo") {
      run.push(block);
    } else {
      flushRun();
      out.push(block);
    }
  }
  flushRun();
  return out;
}

function parseRichBlocks(input: string, ctx: InlineContext, topLevel: boolean): TelegramRichBlock[] {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const blocks: TelegramRichBlock[] = [];
  let i = 0;

  const flushPending = () => {
    if (topLevel && ctx.pending.length > 0) {
      blocks.push(...ctx.pending.splice(0));
    }
  };

  while (i < lines.length) {
    flushPending();
    const line = lines[i];

    // Blank lines
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const lang = fenceMatch[1]?.trim() || "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && FENCE_CLOSE_RE.test(lines[i])) i += 1;
      const code = codeLines.join("\n");
      if (code.length > 0) {
        blocks.push({
          type: "pre",
          text: code,
          ...(lang ? { language: lang } : {}),
        });
      }
      continue;
    }

    // Explicit `MEDIA: <path-or-url>` directive
    const mediaTarget = parseMediaDirective(line);
    if (mediaTarget !== null) {
      blocks.push({ type: "paragraph", text: ["📎 ", { type: "code", text: mediaTargetLabel(mediaTarget) }] });
      if (ctx.resolveMedia) {
        const resolution = ctx.resolveMedia({ src: mediaTarget, origin: "directive" });
        if (resolution.status === "attached") ctx.pending.push(resolution.block);
      }
      i += 1;
      continue;
    }

    // GFM pipe table
    const table = parseMarkdownTableAt(lines, i);
    if (table) {
      blocks.push(buildTableBlock(table, ctx));
      i = table.endIndex;
      continue;
    }

    // Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const size = Math.min(6, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4 | 5 | 6;
      const text = parseInlineRichText(headingMatch[2].trim(), 0, ctx);
      if (text !== "") {
        blocks.push({ type: "heading", size, text });
      }
      i += 1;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      i += 1;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qm = BLOCKQUOTE_RE.exec(lines[i]);
        if (!qm) break;
        quoteLines.push(qm[1]);
        i += 1;
      }
      const inner = parseRichBlocks(quoteLines.join("\n"), ctx, false);
      if (inner.length > 0) {
        blocks.push({ type: "blockquote", blocks: inner });
      }
      continue;
    }

    // Unordered or ordered list
    const unorderedStart = UNORDERED_LIST_RE.exec(line);
    const orderedStart = unorderedStart ? null : ORDERED_LIST_RE.exec(line);
    if (unorderedStart || orderedStart) {
      const isOrdered = Boolean(orderedStart);
      const items: Array<{ blocks: TelegramRichBlock[]; value?: number }> = [];
      while (i < lines.length) {
        const m = isOrdered ? ORDERED_LIST_RE.exec(lines[i]) : UNORDERED_LIST_RE.exec(lines[i]);
        if (!m) break;
        const value = isOrdered ? Number.parseInt(m[1], 10) : undefined;
        const itemLines = [isOrdered ? m[2] : m[1]];
        i += 1;
        while (
          i < lines.length &&
          lines[i].trim().length > 0 &&
          /^\s{2,}/.test(lines[i]) &&
          !UNORDERED_LIST_RE.test(lines[i]) &&
          !ORDERED_LIST_RE.test(lines[i]) &&
          !FENCE_OPEN_RE.test(lines[i])
        ) {
          itemLines.push(lines[i].trim());
          i += 1;
        }
        const text = parseInlineRichText(itemLines.join("\n"), 0, ctx);
        if (text !== "") {
          items.push({
            blocks: [{ type: "paragraph", text }],
            ...(value !== undefined && Number.isFinite(value) ? { value } : {}),
          });
        }
      }
      if (items.length > 0) {
        blocks.push({ type: "list", items });
      }
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const text = parseInlineRichText(paraLines.join("\n").trim(), 0, ctx);
    if (text !== "" && !(typeof text === "string" && text.trim() === "")) {
      blocks.push({ type: "paragraph", text });
    }
  }
  flushPending();

  return blocks;
}

/**
 * Converts Markdown into Telegram Bot API 10.3–10.5 `InputRichBlock`s (native tables, headings,
 * code blocks, lists, blockquotes, inline formatted paragraphs, and — when `resolveMedia` is
 * provided — photo / animation / document blocks with consecutive photos grouped into collages).
 * Media discovered inline are hoisted to top level right after the block that referenced them.
 */
export function markdownToTelegramRichBlocks(input: string, options: MarkdownToRichBlocksOptions = {}): TelegramRichBlock[] {
  const ctx: InlineContext = { resolveMedia: options.resolveMedia, pending: [], wrapFiles: true };
  const blocks = parseRichBlocks(input, ctx, true);
  return groupConsecutivePhotos(blocks, options.collageMaxItems);
}

interface BlockMeasure {
  chars: number;
  blocks: number;
  media: number;
  plain: string;
}

function measureCaption(caption: TelegramRichCaption | undefined): string {
  return caption ? richTextToPlainString(caption.text) : "";
}

function measureBlock(block: TelegramRichBlock): BlockMeasure {
  switch (block.type) {
    case "photo":
    case "animation":
    case "document": {
      const plain = measureCaption(block.caption);
      return { chars: plain.length, blocks: 1, media: 1, plain };
    }
    case "collage": {
      const caption = measureCaption(block.caption);
      let chars = caption.length;
      let count = 1;
      let media = 0;
      const parts: string[] = caption ? [caption] : [];
      for (const child of block.blocks) {
        const m = measureBlock(child);
        chars += m.chars;
        count += m.blocks;
        media += m.media;
        if (m.plain) parts.push(m.plain);
      }
      return { chars, blocks: count, media, plain: parts.join("\n") };
    }
    case "paragraph":
    case "heading": {
      const plain = richTextToPlainString(block.text);
      return { chars: plain.length, blocks: 1, media: 0, plain };
    }
    case "pre":
      return { chars: block.text.length, blocks: 1, media: 0, plain: block.text };
    case "blockquote": {
      let chars = 0;
      let count = 1;
      const parts: string[] = [];
      let media = 0;
      for (const child of block.blocks) {
        const m = measureBlock(child);
        chars += m.chars;
        count += m.blocks;
        media += m.media;
        parts.push(m.plain);
      }
      return { chars, blocks: count, media, plain: parts.join("\n") };
    }
    case "list": {
      let chars = 0;
      let count = 1;
      const parts: string[] = [];
      let media = 0;
      for (const item of block.items) {
        for (const child of item.blocks) {
          const m = measureBlock(child);
          chars += m.chars;
          count += m.blocks;
          media += m.media;
          parts.push(m.plain);
        }
      }
      return { chars, blocks: count, media, plain: parts.join("\n") };
    }
    case "table": {
      let chars = 0;
      const parts: string[] = [];
      for (const row of block.cells) {
        for (const cell of row) {
          if (cell.text !== undefined) {
            const s = richTextToPlainString(cell.text);
            chars += s.length;
            parts.push(s);
          }
        }
      }
      return { chars, blocks: 1, media: 0, plain: parts.join(" ") };
    }
  }
}

function splitOversizedBlock(block: TelegramRichBlock, maxChars: number): TelegramRichBlock[] {
  const m = measureBlock(block);
  if (m.chars <= maxChars) return [block];

  if (block.type === "table" && block.cells.length > 2) {
    const header = block.cells[0];
    const headerChars = header.reduce((sum, cell) => sum + (cell.text ? richTextToPlainString(cell.text).length : 0), 0);
    const out: TelegramRichBlock[] = [];
    let currentRows: TelegramRichTableCell[][] = [header];
    let currentChars = headerChars;

    for (const row of block.cells.slice(1)) {
      const rowChars = row.reduce((sum, cell) => sum + (cell.text ? richTextToPlainString(cell.text).length : 0), 0);
      if (currentRows.length > 1 && currentChars + rowChars > maxChars) {
        out.push({ ...block, cells: currentRows });
        currentRows = [header, row];
        currentChars = headerChars + rowChars;
      } else {
        currentRows.push(row);
        currentChars += rowChars;
      }
    }
    if (currentRows.length > 1) {
      out.push({ ...block, cells: currentRows });
    }
    return out;
  }

  if (block.type === "pre") {
    const out: TelegramRichBlock[] = [];
    for (let offset = 0; offset < block.text.length; offset += maxChars) {
      out.push({
        type: "pre",
        text: block.text.slice(offset, offset + maxChars),
        ...(block.language ? { language: block.language } : {}),
      });
    }
    return out;
  }

  if (block.type === "paragraph" || block.type === "heading") {
    const plain = richTextToPlainString(block.text);
    const out: TelegramRichBlock[] = [];
    for (let offset = 0; offset < plain.length; offset += maxChars) {
      const slice = plain.slice(offset, offset + maxChars);
      out.push(block.type === "heading" ? { type: "heading", size: block.size, text: slice } : { type: "paragraph", text: slice });
    }
    return out;
  }

  return [block];
}

/**
 * Packs rich blocks into one or more Telegram `InputRichMessage` payloads within Bot API 10.3
 * size limits (32,768 chars / 500 blocks / 50 media, using conservative defaults).
 */
export function splitTelegramRichMessages(
  blocks: readonly TelegramRichBlock[],
  maxChars = TELEGRAM_RICH_DEFAULT_MAX_CHARS,
  maxBlocks = TELEGRAM_RICH_DEFAULT_MAX_BLOCKS,
  maxMedia = TELEGRAM_RICH_DEFAULT_MAX_MEDIA,
): TelegramRichMessage[] {
  if (blocks.length === 0) return [];

  const expanded: TelegramRichBlock[] = [];
  for (const block of blocks) {
    expanded.push(...splitOversizedBlock(block, maxChars));
  }

  const messages: TelegramRichMessage[] = [];
  let currentBlocks: TelegramRichBlock[] = [];
  let currentChars = 0;
  let currentBlockCount = 0;
  let currentMedia = 0;
  let currentHasEmail = false;

  const flush = () => {
    if (currentBlocks.length === 0) return;
    messages.push({
      blocks: currentBlocks,
      ...(currentHasEmail ? { skip_entity_detection: true } : {}),
    });
    currentBlocks = [];
    currentChars = 0;
    currentBlockCount = 0;
    currentMedia = 0;
    currentHasEmail = false;
  };

  for (const block of expanded) {
    const m = measureBlock(block);
    if (
      currentBlocks.length > 0 &&
      (currentChars + m.chars > maxChars || currentBlockCount + m.blocks > maxBlocks || currentMedia + m.media > maxMedia)
    ) {
      flush();
    }
    currentBlocks.push(block);
    currentChars += m.chars;
    currentBlockCount += m.blocks;
    currentMedia += m.media;
    if (TELEGRAM_RICH_EMAIL_RE.test(m.plain)) {
      currentHasEmail = true;
    }
  }
  flush();

  return messages;
}

export function richMessageToPlainText(msg: TelegramRichMessage): string {
  return msg.blocks
    .map((b) => measureBlock(b).plain)
    .filter(Boolean)
    .join("\n\n");
}
