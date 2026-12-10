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
import type { TelegramRichMessage } from "./rich.ts";

const execFileAsync = promisify(execFile);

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

export async function resolveRouteBotToken(route: TelegramRoute): Promise<string | null> {
  if (route.botToken && route.botToken.trim().length > 0) {
    return route.botToken.trim();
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
    const response = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: combineSignals(signal, timeoutMs),
    });
    const data = (await response.json()) as TelegramApiResponse<T>;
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
    options: { topicId?: number; replyToMessageId?: number } = {},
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
    return this.call<TelegramMessage>("sendRichMessage", payload);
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
    const file = await this.call<{ file_id: string; file_path?: string; file_size?: number }>("getFile", { file_id: fileId }, signal);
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
}
