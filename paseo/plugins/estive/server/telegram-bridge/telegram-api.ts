import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TelegramRoute } from "../../shared/telegram-bridge/settings.ts";
import {
  markdownToTelegramHtml,
  normalizeOutboundTopicId,
  stripHtmlTags,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramUser,
} from "./format.ts";
import type { TelegramUploadAttachment, TelegramUploadFile } from "./outbound-media.ts";
import type { TelegramRichMessage } from "./rich.ts";

const execFileAsync = promisify(execFile);

export interface TelegramSendMediaOptions {
  caption?: string;
  topicId?: number;
  replyToMessageId?: number;
}

export interface TelegramSendRichMessageOptions {
  topicId?: number;
  replyToMessageId?: number;
  /** Binary uploads referenced from rich media blocks as `attach://<attachName>` (multipart/form-data). */
  attachments?: readonly TelegramUploadAttachment[];
}

function toBlob(file: TelegramUploadFile): Blob {
  return new Blob([new Uint8Array(file.data)], { type: file.contentType ?? "application/octet-stream" });
}

function appendFormFields(form: FormData, fields: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
  };
}

export class TelegramApiError extends Error {
  readonly method: string;
  readonly errorCode: number;
  readonly retryAfterSeconds?: number;

  constructor(method: string, errorCode: number, description: string, retryAfterSeconds?: number) {
    super(`Telegram ${method} failed (${errorCode}): ${description}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.errorCode = errorCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface ResolveBotTokenOptions {
  resolveBitwardenSecret?: (itemIdOrName: string) => Promise<string | null>;
}

export async function resolveRouteBotToken(route: TelegramRoute, options: ResolveBotTokenOptions = {}): Promise<string | null> {
  if (route.botToken && route.botToken.trim().length > 0) {
    return route.botToken.trim();
  }
  if (route.botTokenBitwardenItem && options.resolveBitwardenSecret) {
    const val = (await options.resolveBitwardenSecret(route.botTokenBitwardenItem))?.trim();
    if (val) return val;
  }
  if (route.botTokenEnv) {
    const val = process.env[route.botTokenEnv]?.trim();
    if (val) return val;
  }
  if (route.botTokenSecretTool) {
    try {
      const { stdout } = await execFileAsync("secret-tool", [
        "lookup",
        "service",
        route.botTokenSecretTool.service,
        "type",
        route.botTokenSecretTool.type,
      ]);
      const val = stdout.trim();
      if (val) return val;
    } catch {
      return null;
    }
  }
  return null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_REQUEST_TIMEOUT_MS = 180_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

/** Telegram Bot API `getFile` refuses files above 20 MB; we enforce the same cap while streaming. */
export const TELEGRAM_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export class TelegramFileTooLargeError extends Error {
  readonly maxBytes: number;
  readonly size?: number;

  constructor(maxBytes: number, size?: number) {
    super(`Telegram file exceeds ${maxBytes} bytes${size !== undefined ? ` (${size} bytes)` : ""}`);
    this.name = "TelegramFileTooLargeError";
    this.maxBytes = maxBytes;
    this.size = size;
  }
}

export interface TelegramFileInfo {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_path?: string;
}

export interface TelegramDownloadedFile {
  buffer: Buffer;
  /** Telegram-side relative path (e.g. `photos/file_12.jpg`), useful to infer an extension. */
  filePath: string;
  size: number;
}

export interface DownloadFileOptions {
  maxBytes?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Minimal download surface used by inbound media handling (mockable in tests). */
export interface TelegramFileDownloader {
  downloadFileWithMeta(fileId: string, options?: DownloadFileOptions): Promise<TelegramDownloadedFile>;
}

/**
 * Reads a byte stream into memory, aborting as soon as more than `maxBytes` arrive so a huge
 * (or lying) response can never exhaust daemon memory.
 */
export async function readStreamWithLimit(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TelegramFileTooLargeError(maxBytes, total);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export class TelegramApiClient {
  private readonly token: string;
  private readonly baseUrl: string;

  constructor(token: string) {
    this.token = token;
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  private async call<T>(
    method: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    return this.request<T>(method, { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }, signal, timeoutMs);
  }

  private async callMultipart<T>(
    method: string,
    form: FormData,
    signal?: AbortSignal,
    timeoutMs: number = UPLOAD_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    // fetch sets the multipart boundary content-type header itself.
    return this.request<T>(method, { body: form }, signal, timeoutMs);
  }

  private async request<T>(
    method: string,
    init: { headers?: Record<string, string>; body: string | FormData },
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      ...(init.headers ? { headers: init.headers } : {}),
      body: init.body,
      signal: combineSignals(signal, timeoutMs),
    });
    let data: TelegramApiResponse<T>;
    try {
      data = (await response.json()) as TelegramApiResponse<T>;
    } catch {
      // Non-JSON bodies (e.g. 413 Request Entity Too Large from the edge proxy on oversized uploads).
      throw new TelegramApiError(method, response.status, response.statusText || "non-JSON response");
    }
    if (!data.ok || data.result === undefined) {
      const code = data.error_code ?? response.status;
      const retryAfter = typeof data.parameters?.retry_after === "number" ? data.parameters.retry_after : undefined;
      throw new TelegramApiError(method, code, data.description ?? "unknown error", retryAfter);
    }
    return data.result;
  }

  getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return this.call<TelegramUser>("getMe", {}, signal);
  }

  getUpdates(offset: number, timeoutSeconds: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>(
      "getUpdates",
      {
        offset,
        timeout: timeoutSeconds,
        allowed_updates: ["message"],
      },
      signal,
      Math.max((timeoutSeconds + 15) * 1000, DEFAULT_REQUEST_TIMEOUT_MS),
    );
  }

  async sendChatAction(chatId: string, action: "typing", topicId?: number): Promise<void> {
    const threadId = topicId !== undefined && topicId >= 1 ? topicId : undefined;
    await this.call<boolean>("sendChatAction", {
      chat_id: chatId,
      action,
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
    });
  }

  async sendMessage(
    chatId: string,
    text: string,
    options: { topicId?: number; replyToMessageId?: number; html?: boolean; rawHtml?: boolean } = {},
  ): Promise<TelegramMessage> {
    const threadId = normalizeOutboundTopicId(options.topicId);
    const base: Record<string, unknown> = {
      chat_id: chatId,
      disable_web_page_preview: true,
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
      ...(options.replyToMessageId !== undefined ? { reply_to_message_id: options.replyToMessageId } : {}),
    };

    if (options.rawHtml) {
      try {
        return await this.call<TelegramMessage>("sendMessage", {
          ...base,
          text,
          parse_mode: "HTML",
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("[telegram-bridge] rawHtml sendMessage failed:", msg);
        if (!msg.includes("(400)")) {
          // Transient network error: retry once with HTML preserved before giving up.
          return await this.call<TelegramMessage>("sendMessage", {
            ...base,
            text,
            parse_mode: "HTML",
          });
        }
        return this.call<TelegramMessage>("sendMessage", { ...base, text: stripHtmlTags(text) });
      }
    }

    if (options.html) {
      try {
        return await this.call<TelegramMessage>("sendMessage", {
          ...base,
          text: markdownToTelegramHtml(text),
          parse_mode: "HTML",
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("[telegram-bridge] html sendMessage failed, falling back to plain text:", msg);
      }
    }

    return this.call<TelegramMessage>("sendMessage", { ...base, text });
  }

  async sendRichMessage(
    chatId: string,
    richMessage: TelegramRichMessage,
    options: TelegramSendRichMessageOptions = {},
  ): Promise<TelegramMessage> {
    const threadId = normalizeOutboundTopicId(options.topicId);
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      rich_message: richMessage,
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
      ...(options.replyToMessageId !== undefined
        ? {
            reply_parameters: {
              message_id: options.replyToMessageId,
              allow_sending_without_reply: true,
            },
          }
        : {}),
    };
    const attachments = options.attachments ?? [];
    if (attachments.length === 0) {
      return this.call<TelegramMessage>("sendRichMessage", payload);
    }
    const form = new FormData();
    appendFormFields(form, payload);
    for (const attachment of attachments) {
      form.append(attachment.attachName, toBlob(attachment), attachment.filename);
    }
    return this.callMultipart<TelegramMessage>("sendRichMessage", form);
  }

  /** Sends a photo from an uploaded buffer (multipart) or an HTTPS URL. */
  sendPhoto(chatId: string, photo: TelegramUploadFile | string, options: TelegramSendMediaOptions = {}): Promise<TelegramMessage> {
    return this.sendMedia("sendPhoto", "photo", chatId, photo, options);
  }

  /** Sends a document from an uploaded buffer (multipart) or an HTTPS URL. */
  sendDocument(chatId: string, document: TelegramUploadFile | string, options: TelegramSendMediaOptions = {}): Promise<TelegramMessage> {
    return this.sendMedia("sendDocument", "document", chatId, document, options);
  }

  private async sendMedia(
    method: "sendPhoto" | "sendDocument",
    field: "photo" | "document",
    chatId: string,
    media: TelegramUploadFile | string,
    options: TelegramSendMediaOptions,
  ): Promise<TelegramMessage> {
    const threadId = normalizeOutboundTopicId(options.topicId);
    const fields: Record<string, unknown> = {
      chat_id: chatId,
      ...(options.caption ? { caption: options.caption } : {}),
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
      ...(options.replyToMessageId !== undefined
        ? { reply_parameters: { message_id: options.replyToMessageId, allow_sending_without_reply: true } }
        : {}),
    };
    if (typeof media === "string") {
      return this.call<TelegramMessage>(method, { ...fields, [field]: media });
    }
    const form = new FormData();
    appendFormFields(form, fields);
    form.append(field, toBlob(media), media.filename);
    return this.callMultipart<TelegramMessage>(method, form);
  }

  async deleteMessage(chatId: string, messageId: number): Promise<void> {
    await this.call<boolean>("deleteMessage", {
      chat_id: chatId,
      message_id: messageId,
    });
  }

  async editMessageText(chatId: string, messageId: number, text: string, options: { html?: boolean } = {}): Promise<void> {
    const base: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      disable_web_page_preview: true,
    };

    try {
      if (options.html) {
        await this.call("editMessageText", {
          ...base,
          text: markdownToTelegramHtml(text),
          parse_mode: "HTML",
        });
        return;
      }
      await this.call("editMessageText", { ...base, text });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("message is not modified")) return;
      if (options.html) {
        try {
          await this.call("editMessageText", { ...base, text });
          return;
        } catch {
          // Ignore secondary edit errors on partial previews.
        }
      }
      throw error;
    }
  }

  async syncBotCommands(commands: ReadonlyArray<{ command: string; description: string }>, signal?: AbortSignal): Promise<void> {
    for (const scope of [{ type: "all_private_chats" }, { type: "all_group_chats" }]) {
      await this.call("deleteMyCommands", { scope }, signal).catch(() => {});
    }
    await this.call("setMyCommands", { commands }, signal);
  }

  async downloadFile(fileId: string, signal?: AbortSignal): Promise<Buffer> {
    const stream = await this.downloadFileStream(fileId, signal);
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }

  async downloadFileStream(fileId: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const file = await this.getFileInfo(fileId, signal);
    if (!file.file_path) {
      throw new Error("Telegram getFile returned no file_path");
    }
    const url = `https://api.telegram.org/file/bot${this.token}/${file.file_path}`;
    const response = await fetch(url, { signal: combineSignals(signal, DEFAULT_REQUEST_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      throw new Error(`Telegram file download failed (HTTP ${response.status})`);
    }
    return response.body;
  }

  getFileInfo(fileId: string, signal?: AbortSignal): Promise<TelegramFileInfo> {
    return this.call<TelegramFileInfo>("getFile", { file_id: fileId }, signal);
  }

  /**
   * Downloads a Telegram file into memory with a hard byte cap (default 20 MB), enforced on the
   * advertised `file_size`, the HTTP `content-length`, and while streaming the body.
   */
  async downloadFileWithMeta(fileId: string, options: DownloadFileOptions = {}): Promise<TelegramDownloadedFile> {
    const maxBytes = options.maxBytes ?? TELEGRAM_MAX_DOWNLOAD_BYTES;
    let file: TelegramFileInfo;
    try {
      file = await this.getFileInfo(fileId, options.signal);
    } catch (error) {
      if (error instanceof TelegramApiError && /file is too big/i.test(error.message)) {
        throw new TelegramFileTooLargeError(maxBytes);
      }
      throw error;
    }
    if (typeof file.file_size === "number" && file.file_size > maxBytes) {
      throw new TelegramFileTooLargeError(maxBytes, file.file_size);
    }
    if (!file.file_path) {
      throw new Error("Telegram getFile returned no file_path");
    }
    const url = `https://api.telegram.org/file/bot${this.token}/${file.file_path}`;
    const response = await fetch(url, { signal: combineSignals(options.signal, options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Telegram file download failed (HTTP ${response.status})`);
    }
    const contentLength = Number(response.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new TelegramFileTooLargeError(maxBytes, contentLength);
    }
    const buffer = await readStreamWithLimit(response.body, maxBytes);
    return { buffer, filePath: file.file_path, size: buffer.byteLength };
  }
}
