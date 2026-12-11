import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { McpOAuthRegistration } from "../../shared/mcp-servers/settings.ts";

export interface StoredOAuthToken {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  expiresAt: number | null;
  scope?: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource?: string;
  registrationUsed: McpOAuthRegistration;
  updatedAt: number;
}

export interface TokenStoreFile {
  version: 1;
  tokens: Record<string, StoredOAuthToken>;
}

export interface McpTokenStore {
  get(serverName: string): StoredOAuthToken | undefined;
  set(serverName: string, token: StoredOAuthToken): void;
  delete(serverName: string): boolean;
  all(): Record<string, StoredOAuthToken>;
}

export function defaultMcpTokensPath(env: NodeJS.ProcessEnv = process.env): string {
  const paseoHome = env.PASEO_HOME ? resolve(env.PASEO_HOME) : join(homedir(), ".paseo");
  return join(paseoHome, "plugin-settings", "estive", "mcp-oauth-tokens.json");
}

function isStoredOAuthToken(value: unknown): value is StoredOAuthToken {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.accessToken === "string" &&
    record.accessToken.length > 0 &&
    typeof record.tokenType === "string" &&
    typeof record.tokenEndpoint === "string" &&
    typeof record.clientId === "string" &&
    (record.expiresAt === null || typeof record.expiresAt === "number")
  );
}

export class FileMcpTokenStore implements McpTokenStore {
  readonly #filePath: string;
  #cache: Record<string, StoredOAuthToken> | null = null;

  constructor(filePath: string = defaultMcpTokensPath()) {
    this.#filePath = filePath;
  }

  #load(): Record<string, StoredOAuthToken> {
    if (this.#cache) return this.#cache;
    try {
      const raw = readFileSync(this.#filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<TokenStoreFile>;
      const loaded: Record<string, StoredOAuthToken> = {};
      if (parsed && typeof parsed.tokens === "object" && parsed.tokens !== null) {
        for (const [name, entry] of Object.entries(parsed.tokens)) {
          if (isStoredOAuthToken(entry)) {
            loaded[name] = entry;
          }
        }
      }
      this.#cache = loaded;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        console.error(`[mcp-servers] failed reading token store ${this.#filePath}:`, error);
      }
      this.#cache = {};
    }
    return this.#cache;
  }

  #save(tokens: Record<string, StoredOAuthToken>): void {
    const dir = dirname(this.#filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: TokenStoreFile = { version: 1, tokens };
    const tempPath = `${this.#filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, this.#filePath);
  }

  get(serverName: string): StoredOAuthToken | undefined {
    const entry = this.#load()[serverName];
    return entry ? { ...entry } : undefined;
  }

  set(serverName: string, token: StoredOAuthToken): void {
    const tokens = this.#load();
    tokens[serverName] = { ...token };
    this.#save(tokens);
  }

  delete(serverName: string): boolean {
    const tokens = this.#load();
    if (!Object.hasOwn(tokens, serverName)) return false;
    delete tokens[serverName];
    this.#save(tokens);
    return true;
  }

  all(): Record<string, StoredOAuthToken> {
    const tokens = this.#load();
    const copy: Record<string, StoredOAuthToken> = {};
    for (const [name, entry] of Object.entries(tokens)) {
      copy[name] = { ...entry };
    }
    return copy;
  }
}
