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
  DEFAULT_BITWARDEN_CRED_FILE,
  type ResolvedAirialBitwardenSelection,
  type ResolvedSshHost,
} from "../../shared/agent-airial/settings.ts";
import { canonicalizePath, isExecutable } from "./airial.ts";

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
    const host = rawHost.replace(/^https?:\/\//i, "").split("/")[0]?.split(":")[0]?.toLowerCase().trim();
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
  const folderSet = new Set(selection.folderIds);
  const itemSet = new Set(selection.itemIds);
  const sshHosts: ResolvedSshHost[] = [];
  const httpTargets: BitwardenCompiledHttpTarget[] = [];
  const placeholderEnvVars: Record<string, string> = {};
  const directEnvVars: Record<string, string> = {};
  const matchedItemIds: string[] = [];

  if (folderSet.size === 0 && itemSet.size === 0) {
    return { sshHosts, httpTargets, placeholderEnvVars, directEnvVars, matchedItemIds };
  }

  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) continue;
    const inFolder = Boolean(item.folderId && folderSet.has(item.folderId));
    const inItems = itemSet.has(item.id);
    if (!inFolder && !inItems) continue;
    seen.add(item.id);
    matchedItemIds.push(item.id);

    const classified = classifyBitwardenItem(item);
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

export type DecryptSystemdCredFn = (credPath: string, credentialName: string) => Promise<string>;

function defaultDecryptSystemdCred(credPath: string, credentialName: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "systemd-creds",
      ["decrypt", "--user", `--name=${credentialName}`, credPath, "-"],
      {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10_000,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || error.message;
          reject(new Error(`systemd-creds decrypt failed for "${credPath}": ${detail}`));
          return;
        }
        resolve(stdout.replace(/[\r\n]+$/, ""));
      },
    );
  });
}

export interface BitwardenVaultManagerOptions {
  homeDir?: string;
  hostEnv?: Readonly<Record<string, string | undefined>>;
  execBw?: ExecBwFn;
  resolveBwPath?: (configured: string) => string | null;
  decryptSystemdCred?: DecryptSystemdCredFn;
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
  masterPasswordCredential?: string;
  masterPasswordCredFile?: string;
}

export class BitwardenVaultManager {
  private readonly homeDir: string;
  private readonly hostEnv: Readonly<Record<string, string | undefined>>;
  private readonly execBw: ExecBwFn;
  private readonly findBwPath: (configured: string) => string | null;
  private readonly decryptSystemdCred: DecryptSystemdCredFn;
  private memorySession: string | null = null;
  private memorySessionSource: "memory" | "systemd-creds" = "memory";
  private explicitlyLocked = false;
  private autoUnlockInFlight: Promise<string | null> | null = null;
  private cache: CachedVault | null = null;
  private lastError: string | null = null;
  private config: {
    bwPath: string;
    sessionFile?: string;
    masterPasswordCredential: string;
    masterPasswordCredFile: string;
  } = {
    bwPath: "bw",
    masterPasswordCredential: DEFAULT_BITWARDEN_CREDENTIAL_NAME,
    masterPasswordCredFile: DEFAULT_BITWARDEN_CRED_FILE,
  };

  constructor(options: BitwardenVaultManagerOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.hostEnv = options.hostEnv ?? process.env;
    this.execBw = options.execBw ?? defaultExecBw;
    this.findBwPath = options.resolveBwPath ?? ((configured) => resolveBwBinaryPath(configured, this.homeDir, this.hostEnv));
    this.decryptSystemdCred = options.decryptSystemdCred ?? defaultDecryptSystemdCred;
  }

  configure(config: BitwardenManagerConfig): void {
    const next = {
      bwPath: config.bwPath?.trim() || "bw",
      ...(config.sessionFile?.trim() ? { sessionFile: config.sessionFile.trim() } : {}),
      masterPasswordCredential: config.masterPasswordCredential?.trim() || DEFAULT_BITWARDEN_CREDENTIAL_NAME,
      masterPasswordCredFile: config.masterPasswordCredFile?.trim() || DEFAULT_BITWARDEN_CRED_FILE,
    };
    const changed =
      this.config.bwPath !== next.bwPath ||
      this.config.sessionFile !== next.sessionFile ||
      this.config.masterPasswordCredential !== next.masterPasswordCredential ||
      this.config.masterPasswordCredFile !== next.masterPasswordCredFile;
    this.config = next;
    if (changed) {
      if (this.memorySessionSource === "systemd-creds") {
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

  private async readSealedMasterPassword(): Promise<string | null> {
    const credDir = this.hostEnv.CREDENTIALS_DIRECTORY?.trim();
    if (credDir) {
      const credPath = join(credDir, this.config.masterPasswordCredential);
      if (existsSync(credPath)) {
        const value = readFileSync(credPath, "utf8").replace(/[\r\n]+$/, "");
        if (value) return value;
      }
    }

    const credFilePath = canonicalizePath(this.config.masterPasswordCredFile, this.homeDir);
    if (existsSync(credFilePath)) {
      const value = await this.decryptSystemdCred(credFilePath, this.config.masterPasswordCredential);
      if (value) return value;
    }

    return null;
  }

  private async tryAutoUnlockFromSystemdCreds(bwPath: string): Promise<string | null> {
    if (this.explicitlyLocked) return null;
    if (this.autoUnlockInFlight) return this.autoUnlockInFlight;

    const task = (async () => {
      const password = await this.readSealedMasterPassword();
      if (!password) return null;
      const rawSession = await this.execBw(bwPath, ["unlock", "--raw", "--nointeraction"], {
        env: this.buildBwEnv(null),
        input: `${password}\n`,
        timeoutMs: 20_000,
      });
      const session = rawSession.trim();
      if (!session) {
        throw new Error("bw unlock returned an empty session token");
      }
      this.memorySession = session;
      this.memorySessionSource = "systemd-creds";
      this.lastError = null;
      return session;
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
      if (folderId && folderItemCounts.has(folderId)) {
        folderItemCounts.set(folderId, (folderItemCounts.get(folderId) ?? 0) + 1);
      }
      const classified = classifyBitwardenItem(item);
      return {
        id: item.id,
        name: item.name,
        folderId,
        folderName: folderId ? (folderNameById.get(folderId) ?? null) : null,
        itemType: classified.itemType,
        mode: classified.mode,
        blind: classified.blind,
        summary: classified.summary,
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

  private async loadVault(forceRefresh: boolean): Promise<{ bwPath: string | null; source: BitwardenCatalogOutput["sessionSource"]; vault: CachedVault | null }> {
    const bwPath = this.findBwPath(this.config.bwPath);
    if (!bwPath) {
      this.cache = null;
      return { bwPath: null, source: "none", vault: null };
    }

    let { session, source } = this.resolveSession();
    if (!session) {
      const unlocked = await this.tryAutoUnlockFromSystemdCreds(bwPath);
      if (unlocked) {
        session = unlocked;
        source = "systemd-creds";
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
      // If a cached systemd-creds session went stale, re-unlock once automatically.
      if (source !== "systemd-creds") throw firstError;
      this.memorySession = null;
      this.cache = null;
      const refreshed = await this.tryAutoUnlockFromSystemdCreds(bwPath);
      if (!refreshed) throw firstError;
      session = refreshed;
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
        const unlocked = await this.tryAutoUnlockFromSystemdCreds(bwPath);
        if (unlocked) {
          session = unlocked;
          source = "systemd-creds";
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.lastError = msg;
        return this.toCatalogOutput(bwPath, "none", null, msg);
      }
    }
    if (!session) {
      return this.toCatalogOutput(bwPath, "none", null, "Bitwarden vault is locked (set BW_SESSION, seal bw-master.cred, or unlock first)");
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
      const rawSession = await this.execBw(bwPath, ["unlock", "--raw", "--nointeraction"], {
        env: this.buildBwEnv(null),
        input: `${password}\n`,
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
    if (selection.folderIds.length === 0 && selection.itemIds.length === 0) {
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

  dispose(): void {
    this.memorySession = null;
    this.cache = null;
    this.lastError = null;
  }
}
