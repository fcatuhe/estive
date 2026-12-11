import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { PaseoAgentSendOptions, PaseoApi } from "@getpaseo/client";
import {
  deliverTelegramReply,
  type TelegramBridgeClient,
  TelegramBridgeManager,
  type TelegramReplyDeliveryClient,
} from "../server/telegram-bridge/bridge.ts";
import {
  extractInboundMedia,
  markdownToTelegramHtml,
  shouldTriggerRoute,
  type TelegramMessage,
  type TelegramUpdate,
  wrapFileReferencesInHtml,
} from "../server/telegram-bridge/format.ts";
import {
  buildInboundMediaPayload,
  downloadInboundMedia,
  formatFileSize,
  formatInboundMediaWarning,
  formatInboxDate,
  isPathStrictlyInside,
  MediaGroupBuffer,
  sanitizeInboundFileName,
  saveInboundFile,
  selectInboundMediaSources,
} from "../server/telegram-bridge/inbound-media.ts";
import { extractLineAnchor, formatFileLinkLabel, hrefToLocalPath, splitBareFileReferences } from "../server/telegram-bridge/links.ts";
import {
  OutboundMediaCollector,
  type TelegramUploadAttachment,
  collectRichAttachNames,
  pruneRichMediaBlocks,
  readSafeWorkspaceFile,
  resolveSafeWorkspaceFile,
} from "../server/telegram-bridge/outbound-media.ts";
import {
  convertMarkdownTablesToCodeBlocks,
  groupConsecutivePhotos,
  markdownToTelegramRichBlocks,
  parseInlineRichText,
  splitTelegramRichMessages,
  type TelegramRichBlock,
  type TelegramRichMessage,
} from "../server/telegram-bridge/rich.ts";
import {
  readStreamWithLimit,
  TELEGRAM_MAX_DOWNLOAD_BYTES,
  TelegramApiClient,
  type TelegramDownloadedFile,
  TelegramFileTooLargeError,
} from "../server/telegram-bridge/telegram-api.ts";
import { resolveTelegramRoute, telegramRouteSchema, telegramSettingsSchema } from "../shared/telegram-bridge/settings.ts";

describe("telegram-bridge outbound media & clean file links", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "estive-tg-media-")));
  const ws = join(root, "ws");
  const outside = join(root, "outside");
  const fakeHome = join(root, "home");
  mkdirSync(join(ws, "photos"), { recursive: true });
  mkdirSync(join(ws, "out"), { recursive: true });
  mkdirSync(join(ws, "dir.png"), { recursive: true });
  mkdirSync(join(ws, ".ssh"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  writeFileSync(join(ws, "photos", "img.jpg"), "JPEGDATA");
  writeFileSync(join(ws, "photos", "b.png"), "PNGDATA-B");
  writeFileSync(join(ws, "photos", "c.png"), "PNGDATA-C");
  writeFileSync(join(ws, "photos", "my pic.webp"), "WEBPDATA");
  writeFileSync(join(ws, "photos", "anim.gif"), "GIFDATA");
  writeFileSync(join(ws, "out", "report.pdf"), "%PDF-1.7");
  writeFileSync(join(ws, "out", "song.mp3"), "ID3");
  writeFileSync(join(ws, "bridge.ts"), "export {};\n");
  writeFileSync(join(ws, "MEMORY.md"), "# memory\n");
  writeFileSync(join(ws, "empty.png"), "");
  writeFileSync(join(ws, ".ssh", "id.png"), "KEY");
  writeFileSync(join(outside, "secret.png"), "SECRET");
  symlinkSync(join(outside, "secret.png"), join(ws, "photos", "escape.png"));
  symlinkSync(join(ws, "photos", "img.jpg"), join(ws, "photos", "alias.jpg"));
  const bigPhoto = join(ws, "photos", "big.png");
  const hugeDoc = join(ws, "out", "huge.zip");
  for (const [path, size] of [
    [bigPhoto, 11 * 1024 * 1024],
    [hugeDoc, 51 * 1024 * 1024],
  ] as const) {
    const fd = openSync(path, "w");
    ftruncateSync(fd, size);
    closeSync(fd);
  }

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const imgUrl = `file://${join(ws, "photos", "img.jpg")}`;
  const pdfUrl = `file://${join(ws, "out", "report.pdf")}`;
  const tsUrl = `file://${join(ws, "bridge.ts")}`;

  it("collapses file:// and unsupported links into clean code labels with line anchors (HTML)", () => {
    assert.equal(extractLineAnchor("file:///x/format.ts#L10-L20"), ":10-20");
    assert.equal(extractLineAnchor("file:///x/format.ts#L7"), ":7");
    assert.equal(extractLineAnchor("file:///x/format.ts#L7-L7"), ":7");
    assert.equal(extractLineAnchor("file:///x/format.ts"), null);
    assert.equal(formatFileLinkLabel("format.ts", "file:///x/format.ts#L10-L20"), "format.ts:10-20");
    assert.equal(formatFileLinkLabel("format.ts:10-20", "file:///x/format.ts#L10-L20"), "format.ts:10-20");
    assert.equal(hrefToLocalPath("file:///home/azade/My%20Notes/a.md#L3?x"), "/home/azade/My Notes/a.md");
    assert.equal(hrefToLocalPath("file://evil.example.com/etc/passwd"), null);
    assert.equal(hrefToLocalPath("https://azade.dev/a.png"), null);
    assert.equal(hrefToLocalPath("#section"), null);
    assert.equal(hrefToLocalPath("./out/a%20b.pdf#L2"), "./out/a b.pdf");

    assert.equal(
      markdownToTelegramHtml("Voir [notes.md](file:///home/azade/MEMORY.md) et [format.ts](file:///x/format.ts#L10-L20)."),
      "Voir <code>notes.md</code> et <code>format.ts:10-20</code>.",
    );
    assert.equal(markdownToTelegramHtml("[`bridge.ts`](file:///x/bridge.ts#L5)"), "<code>bridge.ts:5</code>");
    assert.equal(
      markdownToTelegramHtml("[rel](./docs/a.txt) [vs](vscode://file/x) [sec](#top)"),
      "<code>rel</code> <code>vs</code> <code>sec</code>",
    );
    assert.equal(markdownToTelegramHtml("bare file:///home/azade/x%20y.md#L3 here"), "bare <code>/home/azade/x y.md:3</code> here");
    // Real web links stay links (with attribute-safe hrefs); no raw [label](file://...) leaks.
    assert.equal(markdownToTelegramHtml("[**doc**](https://a.io/x?a=1&b=2)"), '<a href="https://a.io/x?a=1&amp;b=2"><b>doc</b></a>');
    assert.doesNotMatch(markdownToTelegramHtml("[x](file:///a/b.md)"), /file:|\]\(/);
    // Fenced and inline code are left untouched
    assert.equal(markdownToTelegramHtml("`[x](file:///a.md)`"), "<code>[x](file:///a.md)</code>");
    assert.equal(markdownToTelegramHtml("```\n[x](file:///a.md) notes.md\n```"), "<pre><code>[x](file:///a.md) notes.md</code></pre>");
  });

  it("collapses file:// links into rich code nodes with line ranges", () => {
    assert.deepEqual(parseInlineRichText("[format.ts](file:///x/format.ts#L10-L20)"), { type: "code", text: "format.ts:10-20" });
    assert.deepEqual(parseInlineRichText("Voir [notes](file:///home/azade/MEMORY.md)."), ["Voir ", { type: "code", text: "notes" }, "."]);
    assert.deepEqual(parseInlineRichText("[`a.ts`](./src/a.ts#L3)"), { type: "code", text: "a.ts:3" });
    assert.deepEqual(parseInlineRichText("see file:///x/y.md#L2 ok"), ["see ", { type: "code", text: "/x/y.md:2" }, " ok"]);
    assert.deepEqual(parseInlineRichText("[doc](https://example.com)"), { type: "url", text: "doc", url: "https://example.com" });
  });

  it("protects bare TLD-colliding filenames from auto-linkification without breaking URLs or code", () => {
    const html = markdownToTelegramHtml(
      "Édite MEMORY.md, server/bridge.ts et run.sh (main.go, lib.rs, app.py). Pas https://azade.dev/notes.md ni x@foo.io ni www.site.io ni file.md.bak. `in.md` [lien](https://a.io/x.md)",
    );
    assert.equal(
      html,
      'Édite <code>MEMORY.md</code>, <code>server/bridge.ts</code> et <code>run.sh</code> (<code>main.go</code>, <code>lib.rs</code>, <code>app.py</code>). Pas https://azade.dev/notes.md ni x@foo.io ni www.site.io ni file.md.bak. <code>in.md</code> <a href="https://a.io/x.md">lien</a>',
    );
    assert.equal(
      wrapFileReferencesInHtml('<a href="https://x.dev/a.md">a.md</a> <pre>b.md</pre> c.md'),
      '<a href="https://x.dev/a.md">a.md</a> <pre>b.md</pre> <code>c.md</code>',
    );
    assert.equal(markdownToTelegramHtml("**README.md**"), "<b><code>README.md</code></b>");
    assert.deepEqual(
      splitBareFileReferences("Lis notes.md puis https://foo.io/a.md").map((s) => s.isFile),
      [false, true, false],
    );
    assert.deepEqual(parseInlineRichText("Édite MEMORY.md et ~/notes/todo.md, pas https://azade.dev/x.md."), [
      "Édite ",
      { type: "code", text: "MEMORY.md" },
      " et ",
      { type: "code", text: "~/notes/todo.md" },
      ", pas https://azade.dev/x.md.",
    ]);
    // Bare web domains (.dev, .ai, .io, .app, .so, .cc) stay clickable; path-qualified refs are wrapped
    assert.equal(
      markdownToTelegramHtml("Voir azade.dev, claude.ai, notion.so, paseo.app, mais lib/foo.so et ./main.cc."),
      "Voir azade.dev, claude.ai, notion.so, paseo.app, mais <code>lib/foo.so</code> et <code>./main.cc</code>.",
    );
    // Link labels are not double-wrapped
    assert.deepEqual(parseInlineRichText("[notes.md](https://x.io/notes.md)"), {
      type: "url",
      text: "notes.md",
      url: "https://x.io/notes.md",
    });
  });

  it("enforces the workspace (agent-airial) security boundary for local media", () => {
    const opts = { homeDir: fakeHome };
    assert.equal(resolveSafeWorkspaceFile(imgUrl, ws, opts)?.path, join(ws, "photos", "img.jpg"));
    assert.equal(resolveSafeWorkspaceFile("photos/img.jpg", ws, opts)?.size, 8);
    assert.equal(resolveSafeWorkspaceFile("~/photos/img.jpg", ws, opts)?.path, join(ws, "photos", "img.jpg"));
    assert.equal(resolveSafeWorkspaceFile(`file://${join(ws, "photos", "my%20pic.webp")}#L1`, ws, opts)?.filename, "my pic.webp");
    // In-workspace symlink canonicalizes to its in-workspace target
    assert.equal(resolveSafeWorkspaceFile("photos/alias.jpg", ws, opts)?.path, join(ws, "photos", "img.jpg"));
    // Rejections: system files, traversal, escaping symlinks, dirs, empty, credentials dirs, oversize, missing, workspace-less
    assert.equal(resolveSafeWorkspaceFile("/etc/passwd", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile("file:///etc/passwd", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile("../outside/secret.png", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile(`${ws}/photos/../../outside/secret.png`, ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile("photos/escape.png", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile("dir.png", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile("empty.png", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile(".ssh/id.png", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile("out/huge.zip", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile("photos/missing.png", ws, opts), null);
    assert.equal(resolveSafeWorkspaceFile(imgUrl, undefined, opts), null);
    assert.equal(resolveSafeWorkspaceFile("file://evil.host/photos/img.jpg", ws, opts), null);

    const collector = new OutboundMediaCollector({ workspaceCwd: ws, homeDir: fakeHome });
    assert.deepEqual(collector.resolve({ src: "/etc/passwd", origin: "directive" }), { status: "rejected" });
    assert.deepEqual(collector.resolve({ src: "photos/escape.png", origin: "image" }), { status: "rejected" });
    assert.deepEqual(collector.resolve({ src: "../outside/secret.png", origin: "image" }), { status: "rejected" });
    // Oversized photo (>10 MB) degrades to a document upload (<=50 MB)
    const big = collector.resolve({ src: bigPhoto, origin: "image" });
    assert.equal(big.status === "attached" ? big.block.type : null, "document");
    assert.equal(collector.items.length, 1);
  });

  it("re-validates descriptors when reading uploads (symlink swap after validation is refused)", async () => {
    const swapTarget = join(ws, "photos", "swap.png");
    writeFileSync(swapTarget, "SWAPDATA");
    const validated = resolveSafeWorkspaceFile(swapTarget, ws, { homeDir: fakeHome });
    assert.ok(validated);
    assert.equal((await readSafeWorkspaceFile(validated, ws, 1024, fakeHome))?.toString(), "SWAPDATA");
    rmSync(swapTarget);
    symlinkSync(join(outside, "secret.png"), swapTarget);
    assert.equal(await readSafeWorkspaceFile(validated, ws, 1024, fakeHome), null);
  });

  it("emits photo / animation / document rich blocks for all three outbound media cases", () => {
    const collector = new OutboundMediaCollector({ workspaceCwd: ws, homeDir: fakeHome });
    const md = [
      "Voici le rendu :",
      "",
      "![Graphique ventes](photos/img.jpg)",
      "",
      `La photo [img.jpg](${imgUrl}) est déjà jointe, ainsi que [anim](photos/anim.gif).`,
      `Code : [bridge.ts](${tsUrl}#L10-L20) et [MEMORY.md](file://${join(ws, "MEMORY.md")}).`,
      `Rapport : [report.pdf](${pdfUrl}) et [secret](file:///etc/passwd).`,
      "",
      "MEDIA: `out/song.mp3`",
      "MEDIA: ../outside/secret.png",
      "![distant](https://cdn.example.com/p/cat.jpg)",
    ].join("\n");
    const blocks = markdownToTelegramRichBlocks(md, { resolveMedia: (ref) => collector.resolve(ref) });
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["paragraph", "photo", "paragraph", "animation", "document", "paragraph", "document", "paragraph", "photo"],
    );
    assert.deepEqual(blocks[1], {
      type: "photo",
      photo: { type: "photo", media: "attach://file0" },
      caption: { text: "Graphique ventes" },
    });
    // Case 2: file:// image link keeps clean inline code; deduplicated against the ![]() above
    assert.ok(blocks[2]?.type === "paragraph");
    if (blocks[2]?.type === "paragraph") {
      const flat = JSON.stringify(blocks[2].text);
      assert.match(flat, /"type":"code","text":"img.jpg"/);
      assert.match(flat, /"type":"code","text":"bridge.ts:10-20"/);
      assert.match(flat, /"type":"code","text":"MEMORY.md"/);
      assert.match(flat, /"type":"code","text":"report.pdf"/);
      assert.match(flat, /"type":"code","text":"secret"/);
      assert.doesNotMatch(flat, /file:/);
    }
    assert.deepEqual(blocks[3], { type: "animation", animation: { type: "animation", media: "attach://file1" } });
    assert.deepEqual(blocks[4], { type: "document", document: { type: "document", media: "attach://file2" } });
    // Case 3: MEDIA: directive keeps a clean label and attaches; escaping directive degrades to text only
    assert.deepEqual(blocks[5], { type: "paragraph", text: ["📎 ", { type: "code", text: "song.mp3" }] });
    assert.deepEqual(blocks[6], { type: "document", document: { type: "document", media: "attach://file3" } });
    assert.deepEqual(blocks[7], { type: "paragraph", text: ["📎 ", { type: "code", text: "secret.png" }] });
    assert.deepEqual(blocks[8], {
      type: "photo",
      photo: { type: "photo", media: "https://cdn.example.com/p/cat.jpg" },
      caption: { text: "distant" },
    });
    // .ts / .md references were never attached
    assert.deepEqual(
      collector.items.map((i) => `${i.kind}:${i.filename}`),
      ["photo:img.jpg", "animation:anim.gif", "document:report.pdf", "document:song.mp3", "photo:cat.jpg"],
    );
    assert.deepEqual(collectRichAttachNames(blocks), ["file0", "file1", "file2", "file3"]);

    // Without a resolver (or outside workspace), images degrade to clean text
    assert.deepEqual(markdownToTelegramRichBlocks("![Graphique](photos/img.jpg)"), [
      { type: "paragraph", text: { type: "code", text: "Graphique" } },
    ]);
    assert.equal(
      markdownToTelegramHtml("![Graphique](photos/img.jpg) ![](https://x.io/a.png)\nMEDIA: out/r.pdf"),
      '<code>Graphique</code> <a href="https://x.io/a.png">a.png</a>\n📎 <code>r.pdf</code>',
    );
    // MEDIA: inside fenced code is left alone
    const fenced = markdownToTelegramRichBlocks("```\nMEDIA: out/report.pdf\n```", { resolveMedia: (ref) => collector.resolve(ref) });
    assert.deepEqual(fenced, [{ type: "pre", text: "MEDIA: out/report.pdf" }]);
  });

  it("groups consecutive photos into collages of at most 10", () => {
    const collector = new OutboundMediaCollector({ workspaceCwd: ws, homeDir: fakeHome });
    const blocks = markdownToTelegramRichBlocks("Album :\n\n![](photos/img.jpg)\n![B](photos/b.png) ![](photos/c.png)\n\nFin.", {
      resolveMedia: (ref) => collector.resolve(ref),
    });
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["paragraph", "collage", "paragraph"],
    );
    if (blocks[1]?.type === "collage") {
      assert.equal(blocks[1].blocks.length, 3);
      assert.deepEqual(blocks[1].blocks[1], { type: "photo", photo: { type: "photo", media: "attach://file1" }, caption: { text: "B" } });
    }
    const photo = (n: number): TelegramRichBlock => ({ type: "photo", photo: { type: "photo", media: `attach://file${n}` } });
    const grouped = groupConsecutivePhotos(Array.from({ length: 12 }, (_, n) => photo(n)));
    assert.deepEqual(
      grouped.map((b) => (b.type === "collage" ? b.blocks.length : 1)),
      [6, 6],
    );
    assert.deepEqual(groupConsecutivePhotos([photo(0)]), [photo(0)]);
    // Pruning a missing upload collapses a 2-photo collage into a single photo
    assert.deepEqual(
      pruneRichMediaBlocks([{ type: "collage", blocks: [photo(0), photo(1)] }], (name) => name !== "file1"),
      [photo(0)],
    );
    // Rich message splitting respects the 50-media cap
    const many = Array.from(
      { length: 60 },
      (_, n): TelegramRichBlock => ({ type: "document", document: { type: "document", media: `attach://file${n}` } }),
    );
    assert.deepEqual(
      splitTelegramRichMessages(many).map((m) => m.blocks.length),
      [50, 10],
    );
  });

  it("cleans file links inside fallback ASCII tables", () => {
    const out = convertMarkdownTablesToCodeBlocks(`| Fichier | Lien |\n|---|---|\n| [a.ts](file:///x/a.ts#L3) | [doc](https://d.io) |`);
    assert.match(out, /\| a\.ts:3\s+\| doc \(https:\/\/d\.io\) \|/);
  });

  it("encodes sendRichMessage as multipart when attachments are present, JSON otherwise", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 1, chat: { id: 1, type: "private" } } }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const api = new TelegramApiClient("TOKEN");
      const rich: TelegramRichMessage = { blocks: [{ type: "photo", photo: { type: "photo", media: "attach://file0" } }] };
      await api.sendRichMessage("42", rich, {
        topicId: 7,
        replyToMessageId: 9,
        attachments: [{ attachName: "file0", filename: "img.jpg", data: Buffer.from("JPEGDATA"), contentType: "image/jpeg" }],
      });
      const multipart = requests[0];
      assert.match(multipart.url, /\/botTOKEN\/sendRichMessage$/);
      assert.ok(multipart.init.body instanceof FormData);
      assert.equal(multipart.init.headers, undefined);
      const form = multipart.init.body as FormData;
      assert.equal(form.get("chat_id"), "42");
      assert.equal(form.get("message_thread_id"), "7");
      assert.deepEqual(JSON.parse(String(form.get("rich_message"))), rich);
      assert.deepEqual(JSON.parse(String(form.get("reply_parameters"))), { message_id: 9, allow_sending_without_reply: true });
      const file = form.get("file0") as File;
      assert.equal(file.name, "img.jpg");
      assert.equal(file.type, "image/jpeg");
      assert.equal(Buffer.from(await file.arrayBuffer()).toString(), "JPEGDATA");

      await api.sendRichMessage("42", { blocks: [{ type: "paragraph", text: "hi" }] });
      assert.equal(typeof requests[1].init.body, "string");
      assert.deepEqual(JSON.parse(String(requests[1].init.body)), {
        chat_id: "42",
        rich_message: { blocks: [{ type: "paragraph", text: "hi" }] },
      });

      await api.sendPhoto(
        "42",
        { filename: "b.png", data: Buffer.from("PNG"), contentType: "image/png" },
        { caption: "Légende", topicId: 7 },
      );
      const photoForm = requests[2].init.body as FormData;
      assert.match(requests[2].url, /\/sendPhoto$/);
      assert.equal(photoForm.get("caption"), "Légende");
      assert.equal((photoForm.get("photo") as File).name, "b.png");

      await api.sendDocument("42", "https://cdn.example.com/r.pdf");
      assert.match(requests[3].url, /\/sendDocument$/);
      assert.deepEqual(JSON.parse(String(requests[3].init.body)), { chat_id: "42", document: "https://cdn.example.com/r.pdf" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  const makeMediaClient = (opts: { failRich?: boolean; failPhoto?: string } = {}) => {
    const calls: string[] = [];
    const richPayloads: Array<{ message: TelegramRichMessage; attachments?: readonly TelegramUploadAttachment[] }> = [];
    const editedTexts: string[] = [];
    const uploads: Array<{ method: string; payload: string; caption?: string }> = [];
    const describePayload = (p: { filename: string; data: Buffer } | string) =>
      typeof p === "string" ? p : `${p.filename}=${p.data.toString()}`;
    const client: TelegramReplyDeliveryClient = {
      async sendMessage(_chatId, text) {
        calls.push(`sendMessage:${text.slice(0, 12)}`);
        return { message_id: 200, date: 1, chat: { id: 1, type: "private" } };
      },
      async editMessageText(_chatId, messageId, text) {
        calls.push(`editMessageText:${messageId}`);
        editedTexts.push(text);
      },
      async sendRichMessage(_chatId, message, options) {
        calls.push("sendRichMessage");
        if (opts.failRich) throw new Error("Telegram sendRichMessage failed (400): unsupported");
        richPayloads.push({ message, attachments: options?.attachments });
        return { message_id: 300, date: 1, chat: { id: 1, type: "private" } };
      },
      async deleteMessage(_chatId, messageId) {
        calls.push(`deleteMessage:${messageId}`);
      },
      async sendPhoto(_chatId, photo, options) {
        calls.push("sendPhoto");
        if (opts.failPhoto) throw new Error(opts.failPhoto);
        uploads.push({ method: "sendPhoto", payload: describePayload(photo), caption: options?.caption });
        return { message_id: 400, date: 1, chat: { id: 1, type: "private" } };
      },
      async sendDocument(_chatId, document, options) {
        calls.push("sendDocument");
        uploads.push({ method: "sendDocument", payload: describePayload(document), caption: options?.caption });
        return { message_id: 500, date: 1, chat: { id: 1, type: "private" } };
      },
    };
    return { client, calls, richPayloads, editedTexts, uploads };
  };

  const mediaReply = [
    "Voici la photo :",
    "",
    "![Vue](photos/img.jpg)",
    "",
    `Et le [rapport](${pdfUrl}), pas de pièce jointe pour [bridge.ts](${tsUrl}#L1-L4).`,
  ].join("\n");

  it("delivers media replies via multipart sendRichMessage and deletes the streaming draft", async () => {
    const rich = makeMediaClient();
    await deliverTelegramReply({
      client: rich.client,
      chatId: "42",
      text: mediaReply,
      draftMessageId: 21,
      workspaceCwd: ws,
      homeDir: fakeHome,
    });
    assert.deepEqual(rich.calls, ["sendRichMessage", "deleteMessage:21"]);
    const sent = rich.richPayloads[0];
    assert.deepEqual(
      sent.message.blocks.map((b) => b.type),
      ["paragraph", "photo", "paragraph", "document"],
    );
    assert.deepEqual(
      sent.attachments?.map((a) => `${a.attachName}:${a.filename}:${a.data.toString()}:${a.contentType}`),
      ["file0:img.jpg:JPEGDATA:image/jpeg", "file1:report.pdf:%PDF-1.7:application/pdf"],
    );

    // Plain reply with only inline code-file references stays on the HTML path (no attachments spam)
    const plain = makeMediaClient();
    await deliverTelegramReply({
      client: plain.client,
      chatId: "42",
      text: `Modifié [bridge.ts](${tsUrl}#L10-L20) et MEMORY.md.`,
      draftMessageId: 22,
      workspaceCwd: ws,
      homeDir: fakeHome,
    });
    assert.deepEqual(plain.calls, ["editMessageText:22"]);

    // Media outside the workspace never triggers uploads
    const escaped = makeMediaClient();
    await deliverTelegramReply({
      client: escaped.client,
      chatId: "42",
      text: "![x](../outside/secret.png)\nMEDIA: /etc/passwd",
      draftMessageId: null,
      workspaceCwd: ws,
      homeDir: fakeHome,
    });
    assert.deepEqual(escaped.calls, ["sendMessage:![x](../outs"]);
  });

  it("falls back to HTML sendMessage plus sendPhoto/sendDocument when sendRichMessage fails", async () => {
    const fallback = makeMediaClient({ failRich: true });
    await deliverTelegramReply({
      client: fallback.client,
      chatId: "42",
      text: mediaReply,
      draftMessageId: 23,
      workspaceCwd: ws,
      homeDir: fakeHome,
    });
    assert.deepEqual(fallback.calls, ["sendRichMessage", "editMessageText:23", "sendPhoto", "sendDocument"]);
    assert.deepEqual(fallback.uploads, [
      { method: "sendPhoto", payload: "img.jpg=JPEGDATA", caption: "Vue" },
      { method: "sendDocument", payload: "report.pdf=%PDF-1.7", caption: undefined },
    ]);
    // The HTML fallback text (rendered by the client via markdownToTelegramHtml) has no raw file links
    assert.doesNotMatch(markdownToTelegramHtml(fallback.editedTexts[0] ?? ""), /file:|\]\(/);

    // sendPhoto dimension errors retry as sendDocument
    const photoErr = makeMediaClient({ failRich: true, failPhoto: "Telegram sendPhoto failed (400): PHOTO_INVALID_DIMENSIONS" });
    await deliverTelegramReply({
      client: photoErr.client,
      chatId: "42",
      text: "![Vue](photos/img.jpg)",
      draftMessageId: null,
      workspaceCwd: ws,
      homeDir: fakeHome,
    });
    assert.deepEqual(photoErr.calls, ["sendRichMessage", "sendMessage:![Vue](photo", "sendPhoto", "sendDocument"]);
    assert.deepEqual(photoErr.uploads, [{ method: "sendDocument", payload: "img.jpg=JPEGDATA", caption: "Vue" }]);

    // Table + failing rich keeps table fallback and still delivers media
    const tableErr = makeMediaClient({ failRich: true });
    await deliverTelegramReply({
      client: tableErr.client,
      chatId: "42",
      text: "| A | B |\n|---|---|\n| 1 | 2 |\n\nMEDIA: out/report.pdf",
      draftMessageId: 24,
      workspaceCwd: ws,
      homeDir: fakeHome,
    });
    assert.deepEqual(tableErr.calls, ["sendRichMessage", "editMessageText:24", "sendDocument"]);
    assert.match(tableErr.editedTexts[0] ?? "", /```\n\| A/);

    // allowRich: false (error replies) never uploads media
    const noRich = makeMediaClient();
    await deliverTelegramReply({
      client: noRich.client,
      chatId: "42",
      text: mediaReply,
      draftMessageId: 25,
      allowRich: false,
      workspaceCwd: ws,
      homeDir: fakeHome,
    });
    assert.deepEqual(noRich.calls, ["editMessageText:25"]);
  });
});

describe("telegram-bridge inbound media", () => {
  const tmpRoots: string[] = [];
  const makeWorkspace = (): string => {
    const dir = mkdtempSync(path.join(tmpdir(), "estive-tg-inbox-"));
    tmpRoots.push(dir);
    return dir;
  };
  after(() => {
    for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
  });

  const dmRoute = resolveTelegramRoute(
    telegramRouteSchema.parse({ id: "dm", chatId: "42", allowedUserIds: ["42"], workspaceCwd: "/tmp/ws", provider: "claude/x" }),
  );
  const groupRoute = resolveTelegramRoute(
    telegramRouteSchema.parse({ id: "grp", chatId: "-100123", allowedUserIds: ["42"], workspaceCwd: "/tmp/ws", provider: "claude/x" }),
  );
  const openGroupRoute = { ...groupRoute, requireMentionInGroup: false };

  const dm = (overrides: Partial<TelegramMessage> = {}): TelegramMessage => ({
    message_id: 1,
    date: 1,
    from: { id: 42, first_name: "Az" },
    chat: { id: 42, type: "private" },
    ...overrides,
  });
  const grp = (overrides: Partial<TelegramMessage> = {}): TelegramMessage => ({
    message_id: 1,
    date: 1,
    from: { id: 42, first_name: "Az" },
    chat: { id: -100123, type: "supergroup" },
    ...overrides,
  });
  const photo = [
    { file_id: "p-small", file_unique_id: "u-small", width: 90, height: 60, file_size: 1_000 },
    { file_id: "p-large", file_unique_id: "u-large", width: 1280, height: 853, file_size: 120_000 },
    { file_id: "p-mid", file_unique_id: "u-mid", width: 320, height: 213, file_size: 10_000 },
  ];

  it("detects inbound media kinds and picks the highest-resolution photo", () => {
    assert.deepEqual(extractInboundMedia(dm({ photo })), {
      kind: "photo",
      fileId: "p-large",
      fileUniqueId: "u-large",
      mimeType: "image/jpeg",
      fileSize: 120_000,
      isImage: true,
    });
    assert.equal(extractInboundMedia(dm({ document: { file_id: "d", file_name: "a.png", mime_type: "image/png" } }))?.isImage, true);
    const pdf = extractInboundMedia(dm({ document: { file_id: "d", file_name: "r.pdf", mime_type: "application/pdf" } }));
    assert.equal(pdf?.kind, "document");
    assert.equal(pdf?.isImage, false);
    assert.equal(extractInboundMedia(dm({ video: { file_id: "v", mime_type: "video/mp4" } }))?.kind, "video");
    assert.equal(
      extractInboundMedia(dm({ animation: { file_id: "a", mime_type: "video/mp4" }, document: { file_id: "a", mime_type: "video/mp4" } }))
        ?.kind,
      "animation",
    );
    assert.equal(extractInboundMedia(dm({ sticker: { file_id: "s", emoji: "🐐" } }))?.mimeType, "image/webp");
    assert.equal(extractInboundMedia(dm({ sticker: { file_id: "s", is_animated: true } })), null);
    assert.equal(extractInboundMedia(dm({ sticker: { file_id: "s", is_video: true } })), null);
    assert.equal(extractInboundMedia(dm({ voice: { file_id: "v" } })), null);
  });

  it("triggers media-only messages in DMs, open groups, or replies to the bot; captions follow mention rules", () => {
    for (const media of [
      { photo },
      { document: { file_id: "d", file_name: "r.pdf" } },
      { video: { file_id: "v" } },
      { sticker: { file_id: "s" } },
    ] satisfies Partial<TelegramMessage>[]) {
      assert.equal(shouldTriggerRoute(dmRoute, dm(media), "azade_bot", 777), true);
      assert.equal(shouldTriggerRoute(openGroupRoute, grp(media), "azade_bot", 777), true);
      assert.equal(shouldTriggerRoute(groupRoute, grp(media), "azade_bot", 777), false);
    }
    // Animated stickers are not downloadable media: nothing to trigger on
    assert.equal(shouldTriggerRoute(dmRoute, dm({ sticker: { file_id: "s", is_animated: true } }), "azade_bot", 777), false);
    // Reply to the bot with a bare photo triggers in mention-required groups
    const botMsg = grp({ message_id: 5, from: { id: 777, is_bot: true, username: "azade_bot" }, text: "Envoie la photo" });
    assert.equal(shouldTriggerRoute(groupRoute, grp({ photo, reply_to_message: botMsg }), "azade_bot", 777), true);
    // Caption mention / callsign rules
    assert.equal(shouldTriggerRoute(groupRoute, grp({ photo, caption: "regarde ça" }), "azade_bot", 777), false);
    assert.equal(shouldTriggerRoute(groupRoute, grp({ photo, caption: "@azade_bot regarde ça" }), "azade_bot", 777), true);
    assert.equal(
      shouldTriggerRoute({ ...groupRoute, callsign: "Azade" }, grp({ photo, caption: "Azade, regarde" }), "azade_bot", 777),
      true,
    );
    // Unauthorized senders never trigger, even in DMs-like open groups
    assert.equal(shouldTriggerRoute(openGroupRoute, grp({ photo, from: { id: 999 } }), "azade_bot", 777), false);
    // receiveMedia: false disables media triggering entirely
    assert.equal(shouldTriggerRoute({ ...dmRoute, receiveMedia: false }, dm({ photo }), "azade_bot", 777), false);
    // receiveMedia stays out of minimal saved JSON and defaults to true
    const minimal = telegramRouteSchema.parse({ id: "m", chatId: "1", workspaceCwd: "/w", provider: "claude" });
    assert.equal("receiveMedia" in minimal, false);
    assert.equal(resolveTelegramRoute(minimal).receiveMedia, true);
  });

  it("selects media sources only from allowed senders, falling back to replied-to media", () => {
    assert.deepEqual(selectInboundMediaSources(groupRoute, [grp({ photo, from: { id: 999 } })]), []);
    assert.deepEqual(selectInboundMediaSources({ ...dmRoute, receiveMedia: false }, [dm({ photo })]), []);
    const quotedDoc = dm({ message_id: 3, document: { file_id: "doc-1", file_unique_id: "du", file_name: "rapport.pdf" } });
    const reply = dm({ message_id: 4, text: "Résume ce PDF", reply_to_message: quotedDoc });
    const sources = selectInboundMediaSources(dmRoute, [reply], reply);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].quoted, true);
    assert.equal(sources[0].ref.fileName, "rapport.pdf");
    // Own media takes precedence over the quoted message's media
    const own = selectInboundMediaSources(dmRoute, [{ ...reply, photo }], reply);
    assert.deepEqual(
      own.map((s) => [s.ref.fileId, s.quoted]),
      [["p-large", false]],
    );
    // Unauthorized reply author cannot pull quoted media either
    const strangerReply = grp({ from: { id: 999 }, text: "@azade_bot lis", reply_to_message: grp({ photo }) });
    assert.deepEqual(selectInboundMediaSources(groupRoute, [strangerReply], strangerReply), []);
  });

  it("sanitizes untrusted file names into a single safe path segment", () => {
    const opts = { fallbackBase: "fichier-120000", mimeType: "application/pdf" };
    assert.equal(sanitizeInboundFileName("../../etc/passwd", opts), "passwd");
    assert.equal(sanitizeInboundFileName("..\\..\\Windows\\evil.exe", opts), "evil.exe");
    assert.equal(sanitizeInboundFileName("rap\u0000port\u202e.pdf", opts), "rapport.pdf");
    assert.equal(sanitizeInboundFileName(".bashrc", opts), "bashrc");
    assert.equal(sanitizeInboundFileName("-rf .pdf", opts), "rf.pdf");
    assert.equal(sanitizeInboundFileName("a..b<c>.txt", opts), "a.b_c_.txt");
    assert.equal(sanitizeInboundFileName("..", opts), "fichier-120000.pdf");
    assert.equal(sanitizeInboundFileName("...", { fallbackBase: "photo-1", mimeType: "image/jpeg" }), "photo-1.jpg");
    assert.equal(sanitizeInboundFileName(undefined, { fallbackBase: "sticker-1", mimeType: "image/webp" }), "sticker-1.webp");
    assert.equal(
      sanitizeInboundFileName(undefined, { fallbackBase: "fichier-1", telegramFilePath: "documents/file_9.CSV" }),
      "fichier-1.csv",
    );
    assert.equal(sanitizeInboundFileName("Makefile", opts), "Makefile");
    const long = sanitizeInboundFileName(`${"x".repeat(300)}.md`, opts);
    assert.equal(long, `${"x".repeat(100)}.md`);
  });

  it("saves inbound files strictly inside <workspace>/.telegram-inbox/<date>/ and rejects traversal", async () => {
    const ws = makeWorkspace();
    const now = new Date(2026, 11, 11, 12, 7, 12);
    const first = await saveInboundFile({ workspaceCwd: ws, fileName: "photo.jpg", data: Buffer.from("a"), now });
    const second = await saveInboundFile({ workspaceCwd: ws, fileName: "photo.jpg", data: Buffer.from("b"), now });
    const expectedDir = path.join(ws, ".telegram-inbox", "2026-12-11");
    assert.equal(first, path.join(expectedDir, "photo.jpg"));
    assert.equal(second, path.join(expectedDir, "photo-2.jpg"));
    assert.equal(readFileSync(first, "utf8"), "a");
    assert.equal(readFileSync(second, "utf8"), "b");
    assert.equal(formatInboxDate(now), "2026-12-11");

    await assert.rejects(() => saveInboundFile({ workspaceCwd: ws, fileName: "../escape.txt", data: Buffer.from("x"), now }), /Unsafe/);
    await assert.rejects(() => saveInboundFile({ workspaceCwd: ws, fileName: "..", data: Buffer.from("x"), now }), /Unsafe/);
    assert.equal(existsSync(path.join(ws, ".telegram-inbox", "escape.txt")), false);

    assert.equal(isPathStrictlyInside("/w/.telegram-inbox/a.txt", "/w/.telegram-inbox"), true);
    assert.equal(isPathStrictlyInside("/w/.telegram-inbox/../x", "/w/.telegram-inbox"), false);
    assert.equal(isPathStrictlyInside("/w/.telegram-inbox-evil/x", "/w/.telegram-inbox"), false);
    assert.equal(isPathStrictlyInside("/w/.telegram-inbox", "/w/.telegram-inbox"), false);

    // A planted `.telegram-inbox` symlink pointing outside the workspace is refused
    const evilWs = makeWorkspace();
    const outside = makeWorkspace();
    symlinkSync(outside, path.join(evilWs, ".telegram-inbox"));
    await assert.rejects(
      () => saveInboundFile({ workspaceCwd: evilWs, fileName: "x.txt", data: Buffer.from("x"), now }),
      /outside workspace/,
    );
    assert.equal(existsSync(path.join(outside, "2026-12-11")), false);
  });

  it("downloads media with size guards and builds the agent prompt + inline images payload", async () => {
    const ws = makeWorkspace();
    const now = new Date(2026, 11, 11, 12, 7, 12);
    const calls: string[] = [];
    const blobs: Record<string, TelegramDownloadedFile> = {
      "p-large": { buffer: Buffer.alloc(3000, 1), filePath: "photos/file_1.jpg", size: 3000 },
      "doc-1": { buffer: Buffer.from("%PDF-1.7"), filePath: "documents/file_2.pdf", size: 8 },
    };
    const downloader = {
      async downloadFileWithMeta(fileId: string): Promise<TelegramDownloadedFile> {
        calls.push(fileId);
        if (fileId === "liar") throw new TelegramFileTooLargeError(TELEGRAM_MAX_DOWNLOAD_BYTES, 30_000_000);
        if (fileId === "broken") throw new Error("ECONNRESET");
        const blob = blobs[fileId];
        if (!blob) throw new Error("missing");
        return blob;
      },
    };
    const collected = await downloadInboundMedia({
      sources: [
        { ref: extractInboundMedia(dm({ photo })) ?? assert.fail("photo"), quoted: false },
        {
          ref: {
            kind: "document",
            fileId: "doc-1",
            fileUniqueId: "du",
            fileName: "../rapport.pdf",
            mimeType: "application/pdf",
            isImage: false,
          },
          quoted: true,
        },
        { ref: { kind: "video", fileId: "huge", fileName: "film.mp4", fileSize: 25 * 1024 * 1024, isImage: false }, quoted: false },
        { ref: { kind: "document", fileId: "liar", fileName: "big.zip", isImage: false }, quoted: false },
        { ref: { kind: "document", fileId: "broken", isImage: false }, quoted: false },
      ],
      downloader,
      workspaceCwd: ws,
      now,
    });
    // Oversized advertised file_size is rejected without hitting the Telegram API at all
    assert.deepEqual(calls, ["p-large", "doc-1", "liar", "broken"]);
    assert.equal(collected.files.length, 2);
    const [photoFile, docFile] = collected.files;
    const dayDir = path.join(ws, ".telegram-inbox", "2026-12-11");
    assert.equal(photoFile.path, path.join(dayDir, "photo-120712.jpg"));
    assert.equal(photoFile.isImage, true);
    assert.ok(photoFile.data);
    assert.equal(docFile.path, path.join(dayDir, "rapport.pdf"));
    assert.equal(docFile.data, undefined);
    assert.equal(readFileSync(docFile.path, "utf8"), "%PDF-1.7");
    assert.deepEqual(
      collected.failures.map((f) => [f.displayName, f.reason]),
      [
        ["film.mp4", "too_large"],
        ["big.zip", "too_large"],
        ["fichier", "download_failed"],
      ],
    );
    assert.equal(formatInboundMediaWarning(collected.failures[0]), "⚠️ Fichier trop volumineux (max 20 Mo) (film.mp4).");
    assert.equal(formatInboundMediaWarning(collected.failures[2]), "⚠️ Impossible de télécharger le fichier.");

    const payload = buildInboundMediaPayload(collected);
    assert.equal(payload.images.length, 1);
    assert.equal(payload.images[0].mimeType, "image/jpeg");
    assert.equal(Buffer.from(payload.images[0].data, "base64").length, 3000);
    assert.deepEqual(payload.attachments, [
      { type: "uploaded_file", id: "telegram-du", fileName: "rapport.pdf", mimeType: "application/pdf", size: 8, path: docFile.path },
    ]);
    const lines = payload.promptBlock.split("\n");
    assert.equal(lines[0], `[Image reçue : photo-120712.jpg (image/jpeg, 3 Ko) → ${photoFile.path}]`);
    assert.equal(lines[1], `[Pièce jointe du message cité : ../rapport.pdf (application/pdf, 8 o) → ${docFile.path}]`);
    assert.equal(lines[2], "[Fichier non reçu : film.mp4 (trop volumineux, max 20 Mo)]");
    assert.equal(lines.length, 5);

    // Inline cap: images beyond the budget stay on disk, referenced by path + uploaded_file
    const capped = buildInboundMediaPayload(
      { files: [photoFile, { ...photoFile, ref: { ...photoFile.ref, fileUniqueId: "u2" }, path: `${photoFile.path}.2` }], failures: [] },
      { inlineImageMaxTotalBytes: 4000 },
    );
    assert.equal(capped.images.length, 1);
    assert.equal(capped.attachments.length, 1);
    assert.equal(capped.attachments[0].type, "uploaded_file");
    assert.match(capped.promptBlock.split("\n")[1] ?? "", /non jointe en ligne/);

    assert.equal(formatFileSize(512), "512 o");
    assert.equal(formatFileSize(245 * 1024), "245 Ko");
    assert.equal(formatFileSize(Math.round(1.2 * 1024 * 1024)), "1,2 Mo");
    assert.equal(formatFileSize(15 * 1024 * 1024), "15 Mo");
  });

  it("enforces the 20 MB cap on getFile file_size, content-length, and while streaming", async () => {
    const big = (n: number) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < n; i++) controller.enqueue(new Uint8Array(1024));
          controller.close();
        },
      });
    await assert.rejects(() => readStreamWithLimit(big(5), 4 * 1024), TelegramFileTooLargeError);
    assert.equal((await readStreamWithLimit(big(4), 4 * 1024)).length, 4096);

    const originalFetch = globalThis.fetch;
    const fetched: string[] = [];
    const respond = (fileSize: number | undefined, body: () => Response) => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        fetched.push(url.includes("/getFile") ? "getFile" : "file");
        if (url.includes("/getFile")) {
          return new Response(JSON.stringify({ ok: true, result: { file_id: "f", file_size: fileSize, file_path: "documents/f.bin" } }));
        }
        return body();
      }) as typeof fetch;
    };
    try {
      const client = new TelegramApiClient("TEST");
      respond(25 * 1024 * 1024, () => new Response("never"));
      await assert.rejects(() => client.downloadFileWithMeta("f"), TelegramFileTooLargeError);
      assert.deepEqual(fetched, ["getFile"]);

      fetched.length = 0;
      respond(undefined, () => new Response(big(8), { headers: { "content-length": String(8 * 1024) } }));
      await assert.rejects(() => client.downloadFileWithMeta("f", { maxBytes: 4 * 1024 }), TelegramFileTooLargeError);

      respond(undefined, () => new Response(big(8)));
      await assert.rejects(() => client.downloadFileWithMeta("f", { maxBytes: 4 * 1024 }), TelegramFileTooLargeError);

      respond(2048, () => new Response(big(2)));
      const ok = await client.downloadFileWithMeta("f");
      assert.equal(ok.size, 2048);
      assert.equal(ok.filePath, "documents/f.bin");

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: file is too big" }))) as typeof fetch;
      await assert.rejects(() => client.downloadFileWithMeta("f"), TelegramFileTooLargeError);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("coalesces album items in MediaGroupBuffer and clears timers without flushing", async () => {
    const flushed: Array<[string, number[]]> = [];
    const buffer = new MediaGroupBuffer<number>({ quietMs: 20, maxItems: 3, onFlush: (key, items) => flushed.push([key, items]) });
    buffer.add("a", 1);
    buffer.add("a", 2);
    buffer.add("b", 10);
    assert.equal(buffer.size, 2);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(flushed, [
      ["a", [1, 2]],
      ["b", [10]],
    ]);
    // maxItems flushes immediately
    buffer.add("c", 1);
    buffer.add("c", 2);
    buffer.add("c", 3);
    assert.deepEqual(flushed[2], ["c", [1, 2, 3]]);
    // clear() drops pending batches and their timers
    buffer.add("d", 1);
    buffer.clear();
    assert.equal(buffer.size, 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(flushed.length, 3);
  });

  describe("TelegramBridgeManager end-to-end with fakes", () => {
    const managers: TelegramBridgeManager[] = [];
    // Always stop managers (even when an assertion fails) so fake long-polls never keep the runner alive.
    afterEach(async () => {
      await Promise.allSettled(managers.splice(0).map((m) => m.stop()));
    });
    const waitFor = async (predicate: () => boolean, timeoutMs = 3000) => {
      const start = Date.now();
      while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const setup = (routeOverrides: Record<string, unknown> = {}) => {
      const workspace = makeWorkspace();
      const sends: Array<{ text: string; options?: PaseoAgentSendOptions }> = [];
      const telegramMessages: string[] = [];
      const downloads: string[] = [];
      const files = new Map<string, Buffer>();
      const pending: TelegramUpdate[][] = [];
      let wake: (() => void) | null = null;
      let nextUpdateId = 1;
      let timelineHandler: ((event: { event: { type: string } }) => void) | null = null;

      const fakeClient = {
        async getMe() {
          return { id: 777, is_bot: true, username: "azade_bot" };
        },
        async syncBotCommands() {},
        async sendChatAction() {},
        async sendMessage(_chatId: string, text: string) {
          telegramMessages.push(text);
          return { message_id: 9000 + telegramMessages.length, date: 1, chat: { id: 42, type: "private" as const } };
        },
        async editMessageText() {},
        async sendRichMessage() {
          return { message_id: 1, date: 1, chat: { id: 42, type: "private" as const } };
        },
        async deleteMessage() {},
        async downloadFileStream(): Promise<ReadableStream<Uint8Array>> {
          throw new Error("unused");
        },
        async downloadFileWithMeta(fileId: string): Promise<TelegramDownloadedFile> {
          downloads.push(fileId);
          const buffer = files.get(fileId) ?? Buffer.from(`bytes:${fileId}`);
          return { buffer, filePath: `photos/${fileId}.jpg`, size: buffer.length };
        },
        async getUpdates(_offset: number, _timeout: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
          const batch = pending.shift();
          if (batch) return batch;
          await new Promise<void>((resolve) => {
            wake = resolve;
            if (signal?.aborted) resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          wake = null;
          return [];
        },
      };

      const paseo = {
        agents: {
          list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
          ref: (id: string) => ({
            refresh: async () => ({ agent: { id, archivedAt: null, metadata: {} } }),
            send: async (text: string, options?: PaseoAgentSendOptions) => {
              sends.push({ text, options });
            },
            archive: async () => {},
            setMetadata: async () => {},
            timeline: {
              subscribe: (handler: (event: { event: { type: string } }) => void) => {
                timelineHandler = handler;
                return Object.assign(() => {}, { ready: Promise.resolve() });
              },
              refetch: async () => ({ entries: [] }),
            },
          }),
        },
        workspaces: { open: async () => ({ agents: { create: async () => ({ id: "agent-1" }) } }) },
        config: { get: async () => ({ config: {} }) },
      } as unknown as PaseoApi;

      const manager = new TelegramBridgeManager(async () => paseo, undefined, {
        createClient: () => fakeClient as unknown as TelegramBridgeClient,
        mediaGroupQuietMs: 40,
      });
      managers.push(manager);

      const push = (...messages: TelegramMessage[]) => {
        pending.push(messages.map((message) => ({ update_id: nextUpdateId++, message })));
        wake?.();
      };

      const start = async () => {
        await manager.applySettings(
          telegramSettingsSchema.parse({
            routes: [
              {
                id: "dm",
                chatId: "42",
                allowedUserIds: ["42"],
                workspaceCwd: workspace,
                provider: "claude/x",
                botToken: "TEST",
                agentId: "agent-1",
                partialUpdates: false,
                ...routeOverrides,
              },
            ],
          }),
        );
      };

      return {
        manager,
        workspace,
        sends,
        telegramMessages,
        downloads,
        files,
        push,
        start,
        completeTurn: () => timelineHandler?.({ event: { type: "turn_completed" } }),
      };
    };

    const albumItem = (id: number, groupId: string, caption?: string): TelegramMessage => ({
      message_id: id,
      date: 1,
      from: { id: 42, first_name: "Az" },
      chat: { id: 42, type: "private" },
      media_group_id: groupId,
      photo: [{ file_id: `album-${id}`, file_unique_id: `ua-${id}`, width: 800, height: 600, file_size: 20 }],
      ...(caption ? { caption } : {}),
    });

    it("coalesces an album into a single turn with all images, then steers a reply-to-photo with its quoted media", async () => {
      const t = setup();
      await t.start();
      t.push(albumItem(101, "g1", "Voici les plans"), albumItem(102, "g1"), albumItem(103, "g1"));
      await waitFor(() => t.sends.length === 1);
      // Give any (buggy) extra flush a chance to show up
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(t.sends.length, 1);
      const [first] = t.sends;
      assert.deepEqual(t.downloads, ["album-101", "album-102", "album-103"]);
      assert.equal(first.options?.images?.length, 3);
      assert.equal(first.options?.attachments, undefined);
      assert.match(first.text, /^Voici les plans\n\n\[Image reçue : photo-\d{6}\.jpg \(image\/jpeg, 15 o\) → /);
      assert.equal(first.text.match(/\[Image reçue/g)?.length, 3);
      const savedPaths = [...first.text.matchAll(/→ (\S+)\]/g)].map((m) => m[1]);
      assert.equal(savedPaths.length, 3);
      for (const saved of savedPaths) {
        assert.ok(saved.startsWith(path.join(t.workspace, ".telegram-inbox")), saved);
        assert.ok(existsSync(saved));
      }

      // Text reply to an earlier photo while the turn is still running: steers with quoted media attached
      t.push({
        message_id: 104,
        date: 1,
        from: { id: 42 },
        chat: { id: 42, type: "private" },
        text: "Et celle-ci ?",
        reply_to_message: { message_id: 50, date: 1, chat: { id: 42, type: "private" }, from: { id: 42 }, photo },
      });
      await waitFor(() => t.sends.length === 2);
      const second = t.sends[1];
      assert.equal(second.options?.activeTurnBehavior, "steer");
      assert.equal(second.options?.images?.length, 1);
      assert.match(second.text, /^Et celle-ci \?\n\n\[Pièce jointe du message cité : photo-\d{6}(-\d+)?\.jpg/);
      assert.equal(t.downloads.at(-1), "p-large");
      await t.manager.stop();
    });

    it("preserves images on queued prompts and replays them when the active turn completes", async () => {
      const t = setup({ activeTurnBehavior: "queue" });
      await t.start();
      t.push({ message_id: 1, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Bonjour" });
      await waitFor(() => t.sends.length === 1);
      t.push({ message_id: 2, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, photo });
      await waitFor(() => t.downloads.length === 1);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(t.sends.length, 1);
      t.completeTurn();
      await waitFor(() => t.sends.length === 2);
      assert.equal(t.sends[1].options?.images?.length, 1);
      assert.match(t.sends[1].text, /^\[Image reçue : photo-/);
      await t.manager.stop();
    });

    it("never downloads media from unauthorized senders and warns on oversized files", async () => {
      const t = setup({ chatId: "-100123", requireMentionInGroup: false });
      await t.start();
      const groupChat = { id: -100123, type: "supergroup" as const };
      t.push(
        { message_id: 1, date: 1, from: { id: 999 }, chat: groupChat, photo, caption: "@azade_bot regarde" },
        { message_id: 2, date: 1, from: { id: 999 }, chat: groupChat, document: { file_id: "evil", file_name: "x.sh" } },
        { message_id: 3, date: 1, from: { id: 999 }, chat: groupChat, media_group_id: "g-evil", photo },
        {
          message_id: 4,
          date: 1,
          from: { id: 42 },
          chat: groupChat,
          document: { file_id: "huge", file_name: "film.mov", file_size: 21 * 1024 * 1024 },
        },
        { message_id: 5, date: 1, from: { id: 42 }, chat: groupChat, text: "ping" },
      );
      await waitFor(() => t.sends.length === 1);
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(t.downloads, []);
      assert.equal(t.manager.getPendingMediaGroupCount(), 0);
      assert.deepEqual(t.telegramMessages, ["⚠️ Fichier trop volumineux (max 20 Mo) (film.mov)."]);
      assert.equal(t.sends.length, 1);
      assert.match(t.sends[0].text, /ping$/);
      assert.doesNotMatch(t.sends[0].text, /film\.mov|regarde/);
      assert.equal(existsSync(path.join(t.workspace, ".telegram-inbox")), false);
      await t.manager.stop();
    });

    it("drops pending album timers on stop() without dispatching", async () => {
      const t = setup();
      await t.start();
      t.push(albumItem(201, "g2", "Album interrompu"), albumItem(202, "g2"));
      await waitFor(() => t.manager.getPendingMediaGroupCount() === 1);
      await t.manager.stop();
      assert.equal(t.manager.getPendingMediaGroupCount(), 0);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(t.sends.length, 0);
      assert.deepEqual(t.downloads, []);
    });
  });
});
