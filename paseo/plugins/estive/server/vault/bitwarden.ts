import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  AIRIAL_PLACEHOLDER_TOKEN,
  type BitwardenCatalogFolder,
  type BitwardenCatalogItem,
  type BitwardenCatalogOutput,
  DEFAULT_BITWARDEN_CREDENTIAL_NAME,
  DEFAULT_BITWARDEN_PASSWORD_CMD_ENV,
  type ResolvedAirialBitwardenSelection,
  type ResolvedSshHost,
} from "../../shared/agent-airial/settings.ts";
import { canonicalizePath, isExecutable } from "../agent-airial/airial.ts";

export interface BwFolder {
  id: string | null;
  name: string;
}

export interface BwField {
  name?: string | null;
  value?: string | null;
  type?: number;
}

export interface BwItem {
  id: string;
  name: string;
  folderId?: string | null;
  type: number;
  notes?: string | null;
  login?: {
    username?: string | null;
    password?: string | null;
    uris?: Array<{ uri?: string | null }> | null;
  } | null;
  sshKey?: {
    privateKey?: string | null;
    publicKey?: string | null;
    fingerprint?: string | null;
  } | null;
  fields?: BwField[] | null;
}

export interface BitwardenCompiledHttpTarget {
  hosts: string[];
  header: string;
  prefix: string;
  authScheme: "header" | "basic";
  basicUser: string;
  allowedPathPrefixes: string[];
  secretValue: string;
}

export interface ResolvedAirialBitwardenSecrets {
  sshHosts: ResolvedSshHost[];
  httpTargets: BitwardenCompiledHttpTarget[];
  placeholderEnvVars: Record<string, string>;
  directEnvVars: Record<string, string>;
  matchedItemIds: string[];
}

export interface ClassifiedBitwardenItem {
  itemType: BitwardenCatalogItem["itemType"];
  mode: BitwardenCatalogItem["mode"];
  blind: boolean;
  summary: string;
  sshHost?: ResolvedSshHost;
  httpTargets?: BitwardenCompiledHttpTarget[];
  placeholderEnvVars?: Record<string, string>;
  directEnvVars?: Record<string, string>;
}

const GITHUB_HOSTS = new Set(["github.com", "api.github.com", "uploads.github.com"]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const SAFE_SSH_TOKEN_RE = /^[^\r\n\t\s#"'`\\]+$/;

function getField(item: BwItem, ...aliases: string[]): string | undefined {
  const fields = item.fields;
  if (!Array.isArray(fields) || fields.length === 0) return undefined;
  const wanted = new Set(aliases.map((a) => a.toLowerCase()));
  for (const field of fields) {
    const name = field.name?.trim().toLowerCase();
    if (!name || !wanted.has(name)) continue;
    const val = field.value?.trim();
    if (val) return val;
  }
  return undefined;
}

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function extractHostsFromUris(item: BwItem): string[] {
  const out = new Set<string>();
  const uris = item.login?.uris ?? [];
  for (const entry of uris) {
    const raw = entry?.uri?.trim();
    if (!raw) continue;
    try {
      const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
      const parsed = new URL(normalized);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const host = parsed.hostname.toLowerCase();
      if (host && host !== "localhost" && !host.startsWith("127.")) {
        out.add(host);
      }
    } catch {
      // Ignore non-URL URI strings.
    }
  }
  for (const rawHost of splitCsv(getField(item, "hosts", "http.hosts", "airial.hosts"))) {
    const host = rawHost
      .replace(/^https?:\/\//i, "")
      .split("/")[0]
      ?.split(":")[0]
      ?.toLowerCase()
      .trim();
    if (host && host !== "localhost" && !host.startsWith("127.")) {
      out.add(host);
    }
  }
  return [...out];
}

function parseSshNameFallback(name: string): { host?: string; user?: string } {
  const trimmed = name.trim();
  if (!trimmed || /\s/.test(trimmed)) return {};
  const atIdx = trimmed.indexOf("@");
  if (atIdx > 0 && atIdx < trimmed.length - 1) {
    const user = trimmed.slice(0, atIdx);
    const host = trimmed.slice(atIdx + 1);
    if (SAFE_SSH_TOKEN_RE.test(user) && SAFE_SSH_TOKEN_RE.test(host)) {
      return { user, host };
    }
    return {};
  }
  if (SAFE_SSH_TOKEN_RE.test(trimmed)) {
    return { host: trimmed };
  }
  return {};
}

function itemTypeLabel(item: BwItem): BitwardenCatalogItem["itemType"] {
  if (item.type === 5) return "ssh";
  if (item.type === 1) return "login";
  if (item.type === 2) return "note";
  return "other";
}

function extractSecretValue(item: BwItem): string | undefined {
  const pw = item.login?.password?.trim();
  if (pw) return pw;
  const fieldToken = getField(item, "token", "secret", "api_key", "apikey", "pat", "password");
  if (fieldToken) return fieldToken;
  const notes = item.notes?.trim();
  if (notes) return notes;
  return undefined;
}

/**
 * Classifies a Bitwarden item into its Airial capability (blind SSH, blind GitHub/HTTP proxy,
 * or explicit direct env var). Pure function with no I/O.
 */
export function classifyBitwardenItem(item: BwItem): ClassifiedBitwardenItem {
  const itemType = itemTypeLabel(item);

  // 1. SSH Key (Bitwarden native type 5, or PEM private key in ssh_key field / notes)
  const rawSshPem =
    item.sshKey?.privateKey?.trim() ||
    getField(item, "ssh_key", "private_key", "ssh.key")?.trim() ||
    (item.notes && PEM_KEY_RE.test(item.notes) ? item.notes.match(PEM_KEY_RE)?.[0] : undefined);

  if (rawSshPem && PEM_KEY_RE.test(rawSshPem)) {
    const fallback = parseSshNameFallback(item.name);
    const hostField = getField(item, "host", "ssh.host", "ssh_host");
    const hostNameField = getField(item, "hostname", "ssh.hostname", "ssh_hostname");
    const userField = getField(item, "user", "ssh.user", "ssh_user") ?? item.login?.username?.trim() ?? fallback.user;
    const portRaw = getField(item, "port", "ssh.port", "ssh_port");
    const parsedPort = portRaw ? Number.parseInt(portRaw, 10) : Number.NaN;
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : undefined;

    const host = hostField && SAFE_SSH_TOKEN_RE.test(hostField) ? hostField : (fallback.host ?? "*");
    const hostName = hostNameField && SAFE_SSH_TOKEN_RE.test(hostNameField) ? hostNameField : undefined;
    const user = userField && SAFE_SSH_TOKEN_RE.test(userField) ? userField : undefined;
    const publicKey = item.sshKey?.publicKey?.trim() || getField(item, "public_key", "ssh.public_key");

    const sshHost: ResolvedSshHost = {
      host,
      ...(hostName ? { hostName } : {}),
      ...(user ? { user } : {}),
      ...(port ? { port } : {}),
      key: "",
      privateKeyPem: rawSshPem.endsWith("\n") ? rawSshPem : `${rawSshPem}\n`,
      ...(publicKey ? { publicKey: publicKey.endsWith("\n") ? publicKey : `${publicKey}\n` } : {}),
      keyLabel: `bw-${item.id.slice(0, 12)}`,
    };

    const targetLabel = [user ? `${user}@` : "", host === "*" ? "any host" : host, hostName && hostName !== host ? ` (${hostName})` : ""]
      .join("")
      .trim();

    return {
      itemType: "ssh",
      mode: "ssh",
      blind: true,
      summary: `Blind SSH · ${targetLabel}`,
      sshHost,
    };
  }

  const secretValue = extractSecretValue(item);
  const hosts = extractHostsFromUris(item);
  const envField = getField(item, "env", "placeholderEnv", "placeholder_env");
  const validEnvName = envField && ENV_NAME_RE.test(envField) ? envField : undefined;

  // 2. HTTP / GitHub blind proxy (when URI or `hosts` field is present and we have a secret)
  if (hosts.length > 0 && secretValue) {
    const customHeader = getField(item, "header", "http.header");
    const customPrefix = getField(item, "prefix", "http.prefix");
    const customScheme = getField(item, "authScheme", "auth_scheme")?.toLowerCase();
    const isGitHub =
      hosts.every((h) => GITHUB_HOSTS.has(h)) && !customHeader && !customPrefix && customScheme !== "basic" && customScheme !== "header";

    if (isGitHub) {
      const repos = splitCsv(getField(item, "allowedRepos", "allowed_repos", "repos")).map((r) => r.replace(/^\/+|\/+$/g, ""));
      const gitPathPrefixes = repos.flatMap((repo) => [`/${repo}/`, `/${repo}.git/`, `/${repo}`]);
      const apiPathPrefixes =
        repos.length > 0 ? ["/user", "/graphql", ...repos.flatMap((repo) => [`/repos/${repo}/`, `/repos/${repo}`])] : [];
      const placeholderEnv = validEnvName ?? "GH_TOKEN";

      const httpTargets: BitwardenCompiledHttpTarget[] = [
        {
          hosts: ["api.github.com", "uploads.github.com"],
          header: "Authorization",
          prefix: "Bearer ",
          authScheme: "header",
          basicUser: "x-access-token",
          allowedPathPrefixes: apiPathPrefixes,
          secretValue,
        },
        {
          hosts: ["github.com"],
          header: "Authorization",
          prefix: "Basic ",
          authScheme: "basic",
          basicUser: "x-access-token",
          allowedPathPrefixes: gitPathPrefixes,
          secretValue,
        },
      ];

      return {
        itemType,
        mode: "github",
        blind: true,
        summary: repos.length > 0 ? `Blind GitHub · ${repos.join(", ")}` : "Blind GitHub (gh + git HTTPS)",
        httpTargets,
        placeholderEnvVars: { [placeholderEnv]: AIRIAL_PLACEHOLDER_TOKEN },
      };
    }

    const authScheme: "header" | "basic" = customScheme === "basic" ? "basic" : "header";
    const header = customHeader ?? "Authorization";
    const prefix = customPrefix ?? (authScheme === "basic" ? "Basic " : "Bearer ");
    const basicUser = item.login?.username?.trim() || "x-access-token";
    const allowedPathPrefixes = splitCsv(getField(item, "allowedPaths", "allowed_paths", "paths"));

    const httpTargets: BitwardenCompiledHttpTarget[] = [
      {
        hosts,
        header,
        prefix,
        authScheme,
        basicUser,
        allowedPathPrefixes,
        secretValue,
      },
    ];
    const placeholderEnvVars = validEnvName ? { [validEnvName]: AIRIAL_PLACEHOLDER_TOKEN } : undefined;

    return {
      itemType,
      mode: "http",
      blind: true,
      summary: `Blind HTTPS · ${hosts.join(", ")}${validEnvName ? ` ($${validEnvName})` : ""}`,
      httpTargets,
      ...(placeholderEnvVars ? { placeholderEnvVars } : {}),
    };
  }

  // 3. Direct env var (only when explicitly requested via custom field `env` and no HTTP host/SSH key)
  if (validEnvName && secretValue) {
    return {
      itemType,
      mode: "env",
      blind: false,
      summary: `Direct env · $${validEnvName} (not blind)`,
      directEnvVars: { [validEnvName]: secretValue },
    };
  }

  return {
    itemType,
    mode: "unmapped",
    blind: true,
    summary: "No proxy target (add URI, SSH key, or custom field 'env')",
  };
}

export function resolveAirialBitwardenSecrets(
  selection: ResolvedAirialBitwardenSelection,
  items: readonly BwItem[],
): ResolvedAirialBitwardenSecrets {
  const sshKeyConfigs = selection.sshKeys ?? [];
  const folderSet = new Set(selection.folderIds);
  const itemSet = new Set(selection.itemIds);
  const sshHosts: ResolvedSshHost[] = [];
  const httpTargets: BitwardenCompiledHttpTarget[] = [];
  const placeholderEnvVars: Record<string, string> = {};
  const directEnvVars: Record<string, string> = {};
  const matchedItemIds: string[] = [];

  if (sshKeyConfigs.length === 0 && folderSet.size === 0 && itemSet.size === 0) {
    return { sshHosts, httpTargets, placeholderEnvVars, directEnvVars, matchedItemIds };
  }

  const itemById = new Map<string, BwItem>();
  for (const item of items) {
    if (!itemById.has(item.id)) itemById.set(item.id, item);
  }

  const seen = new Set<string>();

  // 1. Dedicated Bitwarden SSH keys (with optional Airial-level host/hostName/user/port overrides).
  for (const sshConfig of sshKeyConfigs) {
    if (seen.has(sshConfig.itemId)) continue;
    const item = itemById.get(sshConfig.itemId);
    if (!item) continue;
    const classified = classifyBitwardenItem(item);
    if (!classified.sshHost) continue;
    seen.add(item.id);
    matchedItemIds.push(item.id);
    sshHosts.push({
      ...classified.sshHost,
      ...(sshConfig.host ? { host: sshConfig.host } : {}),
      ...(sshConfig.hostName ? { hostName: sshConfig.hostName } : {}),
      ...(sshConfig.user ? { user: sshConfig.user } : {}),
      ...(sshConfig.port ? { port: sshConfig.port } : {}),
    });
  }

  // 2. Folder and individual Bitwarden secret selections.
  // Folder selections intentionally exclude SSH keys so SSH access stays explicitly managed in `bitwarden.sshKeys`.
  for (const item of items) {
    if (seen.has(item.id)) continue;
    const inFolder = Boolean(item.folderId && folderSet.has(item.folderId));
    const inItems = itemSet.has(item.id);
    if (!inFolder && !inItems) continue;

    const classified = classifyBitwardenItem(item);
    if (classified.mode === "ssh" && !inItems) continue;

    seen.add(item.id);
    matchedItemIds.push(item.id);

    if (classified.sshHost) sshHosts.push(classified.sshHost);
    if (classified.httpTargets) httpTargets.push(...classified.httpTargets);
    if (classified.placeholderEnvVars) Object.assign(placeholderEnvVars, classified.placeholderEnvVars);
    if (classified.directEnvVars) Object.assign(directEnvVars, classified.directEnvVars);
  }

  return { sshHosts, httpTargets, placeholderEnvVars, directEnvVars, matchedItemIds };
}

export function resolveBwBinaryPath(
  configuredPath = "bw",
  homeDir: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  checkExecutable: (path: string) => boolean = isExecutable,
): string | null {
  const trimmed = configuredPath.trim() || "bw";
  if (isAbsolute(trimmed)) {
    return checkExecutable(trimmed) ? trimmed : null;
  }

  const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
  const candidates = [
    ...pathDirs.map((dir) => join(dir, trimmed)),
    join(homeDir, ".local", "share", "mise", "shims", trimmed),
    join(homeDir, ".local", "bin", trimmed),
    join("/usr/local/bin", trimmed),
    join("/usr/bin", trimmed),
  ];

  for (const candidate of candidates) {
    if (checkExecutable(candidate)) return candidate;
  }
  return null;
}

export type ExecBwFn = (
  bwPath: string,
  args: readonly string[],
  options: { env: Record<string, string | undefined>; input?: string; timeoutMs?: number },
) => Promise<string>;

function defaultExecBw(
  bwPath: string,
  args: readonly string[],
  options: { env: Record<string, string | undefined>; input?: string; timeoutMs?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bwPath,
      [...args],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: options.timeoutMs ?? 20_000,
        env: options.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || stdout?.trim() || error.message;
          reject(new Error(detail));
          return;
        }
        resolve(stdout);
      },
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.write(options.input);
      child.stdin.end();
    }
  });
}

export type RunPasswordCommandFn = (
  command: string | readonly string[],
  env: Readonly<Record<string, string | undefined>>,
) => Promise<string>;

function defaultRunPasswordCommand(
  command: string | readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const [file, args] = typeof command === "string" ? ["/bin/sh", ["-c", command]] : [command[0] ?? "", command.slice(1)];

  if (!file) {
    return Promise.reject(new Error("Bitwarden passwordCommand is empty"));
  }

  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10_000,
        env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || error.message;
          reject(new Error(`Bitwarden passwordCommand failed: ${detail}`));
          return;
        }
        resolve(stdout.replace(/[\r\n]+$/, ""));
      },
    );
  });
}

function normalizePasswordCommand(command: string | readonly string[] | undefined): string | string[] | undefined {
  if (!command) return undefined;
  if (typeof command === "string") {
    const trimmed = command.trim();
    return trimmed ? trimmed : undefined;
  }
  const parts = command.map((part) => part.trim()).filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function passwordCommandsEqual(a: string | readonly string[] | undefined, b: string | readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (typeof a === "string" || typeof b === "string" || !a || !b) return false;
  if (a.length !== b.length) return false;
  return a.every((item, idx) => item === b[idx]);
}

export interface BitwardenVaultManagerOptions {
  homeDir?: string;
  hostEnv?: Readonly<Record<string, string | undefined>>;
  execBw?: ExecBwFn;
  resolveBwPath?: (configured: string) => string | null;
  runPasswordCommand?: RunPasswordCommandFn;
}

interface CachedVault {
  sessionFingerprint: string;
  folders: BwFolder[];
  items: BwItem[];
  syncedAt: string;
}

export interface BitwardenManagerConfig {
  bwPath: string;
  sessionFile?: string;
  passwordFile?: string;
  passwordCommand?: string | string[];
}

export class BitwardenVaultManager {
  private readonly homeDir: string;
  private readonly hostEnv: Readonly<Record<string, string | undefined>>;
  private readonly execBw: ExecBwFn;
  private readonly findBwPath: (configured: string) => string | null;
  private readonly runPasswordCommand: RunPasswordCommandFn;
  private memorySession: string | null = null;
  private memorySessionSource: "memory" | "credential" | "command" = "memory";
  private explicitlyLocked = false;
  private autoUnlockInFlight: Promise<{ session: string; source: "credential" | "command" } | null> | null = null;
  private cache: CachedVault | null = null;
  private lastError: string | null = null;
  private config: {
    bwPath: string;
    sessionFile?: string;
    passwordFile?: string;
    passwordCommand?: string | string[];
  } = {
    bwPath: "bw",
  };

  constructor(options: BitwardenVaultManagerOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.hostEnv = options.hostEnv ?? process.env;
    this.execBw = options.execBw ?? defaultExecBw;
    this.findBwPath = options.resolveBwPath ?? ((configured) => resolveBwBinaryPath(configured, this.homeDir, this.hostEnv));
    this.runPasswordCommand = options.runPasswordCommand ?? defaultRunPasswordCommand;
  }

  configure(config: BitwardenManagerConfig): void {
    const passwordCommand = normalizePasswordCommand(config.passwordCommand);
    const next = {
      bwPath: config.bwPath?.trim() || "bw",
      ...(config.sessionFile?.trim() ? { sessionFile: config.sessionFile.trim() } : {}),
      ...(config.passwordFile?.trim() ? { passwordFile: config.passwordFile.trim() } : {}),
      ...(passwordCommand ? { passwordCommand } : {}),
    };
    const changed =
      this.config.bwPath !== next.bwPath ||
      this.config.sessionFile !== next.sessionFile ||
      this.config.passwordFile !== next.passwordFile ||
      !passwordCommandsEqual(this.config.passwordCommand, next.passwordCommand);
    this.config = next;
    if (changed) {
      if (this.memorySessionSource === "credential" || this.memorySessionSource === "command") {
        this.memorySession = null;
      }
      this.cache = null;
      this.lastError = null;
    }
  }

  private resolveSession(): { session: string | null; source: BitwardenCatalogOutput["sessionSource"] } {
    if (this.memorySession) {
      return { session: this.memorySession, source: this.memorySessionSource };
    }
    if (this.config.sessionFile) {
      const resolvedPath = canonicalizePath(this.config.sessionFile, this.homeDir);
      if (existsSync(resolvedPath)) {
        try {
          const val = readFileSync(resolvedPath, "utf8").trim();
          if (val) return { session: val, source: "file" };
        } catch {
          // Ignore unreadable session file; reported as locked.
        }
      }
    }
    const envSession = this.hostEnv.BW_SESSION?.trim();
    if (envSession) {
      return { session: envSession, source: "env" };
    }
    return { session: null, source: "none" };
  }

  private resolvePasswordFile(): string | null {
    if (this.config.passwordFile) {
      return canonicalizePath(this.config.passwordFile, this.homeDir);
    }
    const credDir = this.hostEnv.CREDENTIALS_DIRECTORY?.trim();
    if (credDir) {
      const candidate = join(credDir, DEFAULT_BITWARDEN_CREDENTIAL_NAME);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private resolvePasswordCommand(): string | string[] | null {
    if (this.config.passwordCommand) {
      return this.config.passwordCommand;
    }
    const envCmd = this.hostEnv[DEFAULT_BITWARDEN_PASSWORD_CMD_ENV]?.trim();
    return envCmd ? envCmd : null;
  }

  private async tryAutoUnlock(bwPath: string): Promise<{ session: string; source: "credential" | "command" } | null> {
    if (this.explicitlyLocked) return null;
    const passwordFile = this.resolvePasswordFile();
    const command = passwordFile ? null : this.resolvePasswordCommand();
    if (!passwordFile && !command) return null;
    if (this.autoUnlockInFlight) return this.autoUnlockInFlight;

    const task = (async (): Promise<{ session: string; source: "credential" | "command" }> => {
      let rawSession: string;
      let source: "credential" | "command";
      if (passwordFile) {
        if (!existsSync(passwordFile)) {
          throw new Error(`Bitwarden passwordFile not found: ${passwordFile}`);
        }
        rawSession = await this.execBw(bwPath, ["unlock", "--raw", "--nointeraction", "--passwordfile", passwordFile], {
          env: this.buildBwEnv(null),
          timeoutMs: 20_000,
        });
        source = "credential";
      } else {
        const password = await this.runPasswordCommand(command as string | string[], this.hostEnv);
        if (!password) {
          throw new Error("Bitwarden passwordCommand returned an empty password");
        }
        rawSession = await this.execBw(bwPath, ["unlock", "--raw", "--nointeraction", "--passwordenv", "BW_UNLOCK_PASSWORD"], {
          env: { ...this.buildBwEnv(null), BW_UNLOCK_PASSWORD: password },
          timeoutMs: 20_000,
        });
        source = "command";
      }
      const session = rawSession.trim();
      if (!session) {
        throw new Error("bw unlock returned an empty session token");
      }
      this.memorySession = session;
      this.memorySessionSource = source;
      this.lastError = null;
      return { session, source };
    })().finally(() => {
      if (this.autoUnlockInFlight === task) {
        this.autoUnlockInFlight = null;
      }
    });

    this.autoUnlockInFlight = task;
    return task;
  }

  private buildBwEnv(session?: string | null): Record<string, string | undefined> {
    return {
      ...this.hostEnv,
      ...(session ? { BW_SESSION: session } : {}),
    };
  }

  private toCatalogOutput(
    bwPath: string | null,
    sessionSource: BitwardenCatalogOutput["sessionSource"],
    vault: CachedVault | null,
    error: string | null,
  ): BitwardenCatalogOutput {
    if (!bwPath) {
      return {
        bwAvailable: false,
        bwPath: this.config.bwPath,
        unlocked: false,
        sessionSource: "none",
        syncedAt: null,
        error: error ?? `Bitwarden CLI ("${this.config.bwPath}") not found on host`,
        folders: [],
        items: [],
      };
    }

    if (!vault) {
      return {
        bwAvailable: true,
        bwPath,
        unlocked: false,
        sessionSource,
        syncedAt: null,
        error,
        folders: [],
        items: [],
      };
    }

    const folderNameById = new Map<string, string>();
    const folderItemCounts = new Map<string, number>();
    for (const folder of vault.folders) {
      if (folder.id) {
        folderNameById.set(folder.id, folder.name);
        folderItemCounts.set(folder.id, 0);
      }
    }

    const items: BitwardenCatalogItem[] = vault.items.map((item) => {
      const folderId = item.folderId ?? null;
      const classified = classifyBitwardenItem(item);
      if (folderId && folderItemCounts.has(folderId) && classified.mode !== "ssh") {
        folderItemCounts.set(folderId, (folderItemCounts.get(folderId) ?? 0) + 1);
      }
      return {
        id: item.id,
        name: item.name,
        folderId,
        folderName: folderId ? (folderNameById.get(folderId) ?? null) : null,
        itemType: classified.itemType,
        mode: classified.mode,
        blind: classified.blind,
        summary: classified.summary,
        ...(classified.sshHost?.host ? { sshHost: classified.sshHost.host } : {}),
        ...(classified.sshHost?.hostName ? { sshHostName: classified.sshHost.hostName } : {}),
        ...(classified.sshHost?.user ? { sshUser: classified.sshHost.user } : {}),
        ...(classified.sshHost?.port ? { sshPort: classified.sshHost.port } : {}),
      };
    });

    items.sort((a, b) => {
      const folderCmp = (a.folderName ?? "\uffff").localeCompare(b.folderName ?? "\uffff");
      return folderCmp !== 0 ? folderCmp : a.name.localeCompare(b.name);
    });

    const folders: BitwardenCatalogFolder[] = vault.folders
      .filter((f): f is { id: string; name: string } => typeof f.id === "string" && f.id.length > 0)
      .map((f) => ({
        id: f.id,
        name: f.name,
        itemCount: folderItemCounts.get(f.id) ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      bwAvailable: true,
      bwPath,
      unlocked: true,
      sessionSource,
      syncedAt: vault.syncedAt,
      error,
      folders,
      items,
    };
  }

  private async loadVault(
    forceRefresh: boolean,
  ): Promise<{ bwPath: string | null; source: BitwardenCatalogOutput["sessionSource"]; vault: CachedVault | null }> {
    const bwPath = this.findBwPath(this.config.bwPath);
    if (!bwPath) {
      this.cache = null;
      return { bwPath: null, source: "none", vault: null };
    }

    let { session, source } = this.resolveSession();
    if (!session) {
      const unlocked = await this.tryAutoUnlock(bwPath);
      if (unlocked) {
        session = unlocked.session;
        source = unlocked.source;
      } else {
        this.cache = null;
        return { bwPath, source: "none", vault: null };
      }
    }

    if (!forceRefresh && this.cache && this.cache.sessionFingerprint === session) {
      return { bwPath, source, vault: this.cache };
    }

    const fetchWithSession = async (activeSession: string) => {
      const env = this.buildBwEnv(activeSession);
      return Promise.all([
        this.execBw(bwPath, ["list", "folders", "--nointeraction"], { env }),
        this.execBw(bwPath, ["list", "items", "--nointeraction"], { env }),
      ]);
    };

    let foldersRaw: string;
    let itemsRaw: string;
    try {
      [foldersRaw, itemsRaw] = await fetchWithSession(session);
    } catch (firstError) {
      // If a cached auto-unlocked session went stale, re-unlock once automatically.
      if (source !== "credential" && source !== "command") throw firstError;
      this.memorySession = null;
      this.cache = null;
      const refreshed = await this.tryAutoUnlock(bwPath);
      if (!refreshed) throw firstError;
      session = refreshed.session;
      source = refreshed.source;
      [foldersRaw, itemsRaw] = await fetchWithSession(session);
    }

    const folders = JSON.parse(foldersRaw) as BwFolder[];
    const items = JSON.parse(itemsRaw) as BwItem[];
    this.cache = {
      sessionFingerprint: session,
      folders: Array.isArray(folders) ? folders : [],
      items: Array.isArray(items) ? items : [],
      syncedAt: new Date().toISOString(),
    };
    this.lastError = null;
    return { bwPath, source, vault: this.cache };
  }

  async getCatalog(options: { refresh?: boolean } = {}): Promise<BitwardenCatalogOutput> {
    try {
      const { bwPath, source, vault } = await this.loadVault(Boolean(options.refresh));
      return this.toCatalogOutput(bwPath, source, vault, this.lastError);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.lastError = msg;
      this.cache = null;
      const bwPath = this.findBwPath(this.config.bwPath);
      const { source } = this.resolveSession();
      return this.toCatalogOutput(bwPath, source, null, msg);
    }
  }

  async sync(): Promise<BitwardenCatalogOutput> {
    const bwPath = this.findBwPath(this.config.bwPath);
    if (!bwPath) {
      return this.toCatalogOutput(null, "none", null, `Bitwarden CLI ("${this.config.bwPath}") not found on host`);
    }
    this.explicitlyLocked = false;
    let { session, source } = this.resolveSession();
    if (!session) {
      try {
        const unlocked = await this.tryAutoUnlock(bwPath);
        if (unlocked) {
          session = unlocked.session;
          source = unlocked.source;
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.lastError = msg;
        return this.toCatalogOutput(bwPath, "none", null, msg);
      }
    }
    if (!session) {
      return this.toCatalogOutput(
        bwPath,
        "none",
        null,
        "Bitwarden vault is locked (mount $CREDENTIALS_DIRECTORY/bw-master, set bitwarden.passwordFile/passwordCommand, or unlock first)",
      );
    }
    try {
      await this.execBw(bwPath, ["sync", "--nointeraction"], { env: this.buildBwEnv(session), timeoutMs: 30_000 });
      const loaded = await this.loadVault(true);
      return this.toCatalogOutput(loaded.bwPath, loaded.source, loaded.vault, null);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.lastError = msg;
      return this.toCatalogOutput(bwPath, source, this.cache, msg);
    }
  }

  async unlock(password: string): Promise<BitwardenCatalogOutput> {
    const bwPath = this.findBwPath(this.config.bwPath);
    if (!bwPath) {
      return this.toCatalogOutput(null, "none", null, `Bitwarden CLI ("${this.config.bwPath}") not found on host`);
    }
    try {
      const rawSession = await this.execBw(bwPath, ["unlock", "--raw", "--nointeraction", "--passwordenv", "BW_UNLOCK_PASSWORD"], {
        env: { ...this.buildBwEnv(null), BW_UNLOCK_PASSWORD: password },
        timeoutMs: 20_000,
      });
      const session = rawSession.trim();
      if (!session) {
        throw new Error("bw unlock returned an empty session token");
      }
      this.memorySession = session;
      this.memorySessionSource = "memory";
      this.explicitlyLocked = false;
      this.lastError = null;
      const loaded = await this.loadVault(true);
      return this.toCatalogOutput(loaded.bwPath, loaded.source, loaded.vault, null);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.lastError = msg;
      return this.toCatalogOutput(bwPath, this.resolveSession().source, this.cache, msg);
    }
  }

  lock(): BitwardenCatalogOutput {
    this.memorySession = null;
    this.explicitlyLocked = true;
    this.cache = null;
    this.lastError = null;
    const bwPath = this.findBwPath(this.config.bwPath);
    const { source } = this.resolveSession();
    return this.toCatalogOutput(bwPath, source, null, null);
  }

  /**
   * Resolves all Bitwarden secrets selected by an Airial rule.
   * Fails closed if the rule selects folders or items while Bitwarden is unavailable or locked.
   */
  async resolveRuleSecrets(ruleId: string, selection: ResolvedAirialBitwardenSelection): Promise<ResolvedAirialBitwardenSecrets> {
    if ((selection.sshKeys?.length ?? 0) === 0 && selection.folderIds.length === 0 && selection.itemIds.length === 0) {
      return { sshHosts: [], httpTargets: [], placeholderEnvVars: {}, directEnvVars: {}, matchedItemIds: [] };
    }
    const { bwPath, vault } = await this.loadVault(false);
    if (!bwPath) {
      throw new Error(`agent-airial: rule "${ruleId}" selects Bitwarden secrets, but "${this.config.bwPath}" CLI was not found on host`);
    }
    if (!vault) {
      throw new Error(
        `agent-airial: rule "${ruleId}" selects Bitwarden secrets, but Bitwarden is locked — unlock under Settings → Airial or set BW_SESSION`,
      );
    }
    return resolveAirialBitwardenSecrets(selection, vault.items);
  }

  /**
   * Resolves a single secret string (password, notes, or token custom field) from Bitwarden by item ID or exact name.
   * Returns null if Bitwarden is unavailable, locked, or the item is not found.
   */
  async resolveSecretValue(itemIdOrName: string): Promise<string | null> {
    const query = itemIdOrName.trim();
    if (!query) return null;
    try {
      const { vault } = await this.loadVault(false);
      if (!vault) return null;
      const lower = query.toLowerCase();
      const item =
        vault.items.find((entry) => entry.id === query) ?? vault.items.find((entry) => entry.name.trim().toLowerCase() === lower);
      if (!item) return null;
      const direct = item.login?.password?.trim() || item.notes?.trim();
      if (direct) return direct;
      for (const field of item.fields ?? []) {
        const fname = field.name?.trim().toLowerCase();
        const fval = field.value?.trim();
        if (fval && (fname === "token" || fname === "bot_token" || fname === "password" || fname === "value")) {
          return fval;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.memorySession = null;
    this.cache = null;
    this.lastError = null;
  }
}
