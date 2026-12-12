import { randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { McpRemoteServerEntry } from "../../shared/mcp-servers/settings.ts";
import type { McpOAuthManager } from "./oauth.ts";

export const PROXY_AUTH_HEADER = "x-estive-mcp-proxy";
const MAX_BODY_BYTES = 16 * 1024 * 1024;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
  "authorization",
  PROXY_AUTH_HEADER,
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

export interface McpAuthProxyOptions {
  getServer: (name: string) => McpRemoteServerEntry | undefined;
  resolveHeaders: (name: string, server: McpRemoteServerEntry) => Record<string, string> | Promise<Record<string, string>>;
  oauth: McpOAuthManager;
  fetchImpl?: typeof fetch;
  onServerError?: (name: string, error: string) => void;
  onServerSuccess?: (name: string) => void;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return undefined;

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
    }
    chunks.push(buf);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function buildUpstreamUrl(baseRaw: string, extraPath: string, search: string): string {
  const upstream = new URL(baseRaw);
  if (extraPath) {
    const basePath = upstream.pathname.endsWith("/") ? upstream.pathname.slice(0, -1) : upstream.pathname;
    upstream.pathname = `${basePath}${extraPath}`;
  }
  if (search) {
    const incomingParams = new URLSearchParams(search);
    for (const [key, value] of incomingParams.entries()) {
      upstream.searchParams.append(key, value);
    }
  }
  return upstream.toString();
}

export class McpAuthProxy {
  readonly #options: McpAuthProxyOptions;
  readonly #fetchImpl: typeof fetch;
  readonly #serverSecrets = new Map<string, string>();
  #server: Server | null = null;
  #port: number | null = null;
  #starting: Promise<number> | null = null;

  constructor(options: McpAuthProxyOptions) {
    this.#options = options;
    this.#fetchImpl = options.fetchImpl ?? fetch;
  }

  get port(): number | null {
    return this.#port;
  }

  get baseUrl(): string | null {
    return this.#port !== null ? `http://127.0.0.1:${this.#port}` : null;
  }

  urlFor(serverName: string): string {
    if (this.#port === null) {
      throw new Error("MCP auth proxy is not started.");
    }
    return `http://127.0.0.1:${this.#port}/mcp/${encodeURIComponent(serverName)}`;
  }

  authHeaders(serverName: string): Record<string, string> {
    let secret = this.#serverSecrets.get(serverName);
    if (!secret) {
      secret = randomBytes(24).toString("hex");
      this.#serverSecrets.set(serverName, secret);
    }
    return { [PROXY_AUTH_HEADER]: secret };
  }

  async ensureStarted(): Promise<number> {
    if (this.#port !== null) return this.#port;
    if (this.#starting) return await this.#starting;

    this.#starting = new Promise<number>((resolvePromise, rejectPromise) => {
      const server = createServer((req, res) => {
        void this.#handleRequest(req, res).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "mcp_proxy_error", message }));
          } else {
            res.destroy();
          }
        });
      });

      server.once("error", (error) => {
        this.#starting = null;
        rejectPromise(error);
      });

      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo | null;
        if (!address || typeof address.port !== "number") {
          server.close();
          this.#starting = null;
          rejectPromise(new Error("Failed to determine MCP auth proxy port."));
          return;
        }
        this.#server = server;
        this.#port = address.port;
        this.#starting = null;
        resolvePromise(address.port);
      });
    });

    return await this.#starting;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#port = null;
    this.#starting = null;
    this.#serverSecrets.clear();
    if (!server) return;
    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise());
    });
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = reqUrl.pathname.match(/^\/mcp\/([^/]+)(\/.*)?$/);
    if (!match?.[1]) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    const serverName = decodeURIComponent(match[1]);
    const extraPath = match[2] ?? "";
    const tokenHeader = req.headers[PROXY_AUTH_HEADER];
    const providedSecret = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    const expectedSecret = this.#serverSecrets.get(serverName);
    if (!providedSecret || !expectedSecret || !constantTimeEqual(providedSecret, expectedSecret)) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    const serverConfig = this.#options.getServer(serverName);
    if (!serverConfig || !serverConfig.enabled) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unknown_mcp_server", server: serverName }));
      return;
    }

    const body = await readRequestBody(req);
    const upstreamUrl = buildUpstreamUrl(serverConfig.url, extraPath, reqUrl.search);

    const buildHeaders = async (forceRefresh: boolean): Promise<Record<string, string>> => {
      const forwarded: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || value === undefined) continue;
        forwarded[lower] = Array.isArray(value) ? value.join(", ") : value;
      }

      const staticHeaders = await this.#options.resolveHeaders(serverName, serverConfig);
      for (const [key, value] of Object.entries(staticHeaders)) {
        forwarded[key.toLowerCase()] = value;
      }

      if (serverConfig.auth?.type === "oauth") {
        const accessToken = await this.#options.oauth.getValidAccessToken(serverName, { forceRefresh });
        forwarded.authorization = `Bearer ${accessToken}`;
      }

      return forwarded;
    };

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.once("close", onClose);

    try {
      let headers = await buildHeaders(false);
      let upstreamRes = await this.#fetchImpl(upstreamUrl, {
        method: req.method ?? "GET",
        headers,
        body: body ? new Uint8Array(body) : undefined,
        signal: controller.signal,
      });

      if (upstreamRes.status === 401 && serverConfig.auth?.type === "oauth") {
        const token = this.#options.oauth.getToken(serverName);
        if (token?.refreshToken) {
          try {
            await upstreamRes.body?.cancel();
          } catch {
            // Ignore cancel errors before retry.
          }
          headers = await buildHeaders(true);
          upstreamRes = await this.#fetchImpl(upstreamUrl, {
            method: req.method ?? "GET",
            headers,
            body: body ? new Uint8Array(body) : undefined,
            signal: controller.signal,
          });
        }
      }

      this.#options.onServerSuccess?.(serverName);

      const responseHeaders: Record<string, string | string[]> = {};
      upstreamRes.headers.forEach((value, key) => {
        if (HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) return;
        responseHeaders[key] = value;
      });
      res.writeHead(upstreamRes.status, responseHeaders);

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as WebReadableStream);
      await new Promise<void>((resolvePromise, rejectPromise) => {
        nodeStream.on("error", (err) => {
          if (controller.signal.aborted) {
            resolvePromise();
          } else {
            rejectPromise(err);
          }
        });
        res.on("finish", () => resolvePromise());
        res.on("close", () => resolvePromise());
        nodeStream.pipe(res);
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const msg = error instanceof Error ? error.message : String(error);
      this.#options.onServerError?.(serverName, msg);
      throw error;
    } finally {
      res.off("close", onClose);
    }
  }
}
