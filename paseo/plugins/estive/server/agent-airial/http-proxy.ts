import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import tls from "node:tls";
import {
  AIRIAL_PLACEHOLDER_TOKEN,
  type HttpAuthRule,
  type ResolvedAirialRule,
  type SecretSource,
  resolveHttpAuthRules,
} from "../../shared/agent-airial/settings.ts";
import { canonicalizePath } from "./airial.ts";

const SYSTEM_CA_CANDIDATES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem"] as const;

export interface HttpProxyRuntime {
  port: number;
  proxyUrl: string;
  hostCertDir: string;
  airialCertDir: string;
  airialCaCertPath: string;
  airialCaBundlePath: string;
  placeholderEnvVars: Record<string, string>;
}

export interface PreResolvedHttpTarget {
  hosts: string[];
  header: string;
  prefix: string;
  authScheme: "header" | "basic";
  basicUser: string;
  allowedPathPrefixes: string[];
  secretValue: string;
}

interface CompiledTarget {
  hosts: string[];
  header: string;
  prefix: string;
  authScheme: "header" | "basic";
  basicUser: string;
  allowedPathPrefixes: string[];
  secretValue: string;
  hostsSet: Set<string>;
}

interface LeafCert {
  key: string;
  cert: string;
}

interface RunningHttpProxy {
  signature: string;
  rootDir: string;
  certDir: string;
  port: number;
  server: http.Server;
  sockets: Set<net.Socket>;
  placeholderEnvVars: Record<string, string>;
}

interface PendingHttpProxyStart {
  ruleId: string;
  signature: string;
  cancelled: boolean;
  promise: Promise<RunningHttpProxy>;
}

export interface HttpProxyManagerOptions {
  baseDir?: string;
  homeDir?: string;
  hostEnv?: Readonly<Record<string, string | undefined>>;
  /** Test-only escape hatch allowing upstream connections to loopback addresses. */
  allowLoopbackUpstream?: boolean;
  /** Test-only extra CA certificate trusted when connecting to upstream HTTPS servers. */
  upstreamCa?: string;
}

function defaultBaseDir(): string {
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && existsSync(xdg)) {
    return join(xdg, "agent-airial", "http");
  }
  return join(homedir(), ".cache", "agent-airial", "http");
}

function findSystemCaBundle(): string {
  for (const candidate of SYSTEM_CA_CANDIDATES) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  return "";
}

export function isForbiddenUpstreamAddress(ip: string | undefined): boolean {
  if (!ip) return true;
  const normalized = ip.toLowerCase().trim();
  if (normalized === "::1" || normalized === "::" || normalized === "0.0.0.0") return true;
  if (normalized.startsWith("127.")) return true;
  if (normalized.startsWith("169.254.")) return true;
  if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("::ffff:")) {
    return isForbiddenUpstreamAddress(normalized.slice("::ffff:".length));
  }
  return false;
}

export function isForbiddenHostname(host: string): boolean {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (net.isIP(lower)) return isForbiddenUpstreamAddress(lower);
  return false;
}

export function resolveSecretSource(
  source: SecretSource,
  homeDir: string = homedir(),
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if ("file" in source) {
    const resolved = canonicalizePath(source.file, homeDir);
    if (!existsSync(resolved)) {
      throw new Error(`agent-airial: HTTP auth secret file "${source.file}" (resolved "${resolved}") not found`);
    }
    const value = readFileSync(resolved, "utf8").replace(/[\r\n]+$/, "");
    if (!value) {
      throw new Error(`agent-airial: HTTP auth secret file "${source.file}" is empty`);
    }
    return value;
  }

  if ("env" in source) {
    const value = hostEnv[source.env]?.trim();
    if (!value) {
      throw new Error(`agent-airial: HTTP auth secret env var "${source.env}" is not set on host`);
    }
    return value;
  }

  const args: string[] = ["lookup"];
  for (const [k, v] of Object.entries(source.secretService)) {
    args.push(k, v);
  }
  const value = execFileSync("secret-tool", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/[\r\n]+$/, "");
  if (!value) {
    throw new Error("agent-airial: HTTP auth secretService lookup returned empty secret");
  }
  return value;
}

export function matchesAllowedPath(rawUrl: string, allowedPathPrefixes: readonly string[]): boolean {
  if (allowedPathPrefixes.length === 0) return true;
  let pathname: string;
  try {
    pathname = new URL(rawUrl, "https://placeholder.invalid").pathname;
  } catch {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  // Reject path traversal attempts before checking prefixes.
  if (decoded.split("/").includes("..")) return false;
  const normalized = posix.normalize(decoded);

  return allowedPathPrefixes.some((prefix) => {
    const cleanPrefix = prefix.startsWith("/") ? prefix : `/${prefix}`;
    if (normalized === cleanPrefix) return true;
    if (cleanPrefix.endsWith("/")) return normalized.startsWith(cleanPrefix);
    return normalized.startsWith(`${cleanPrefix}/`) || normalized.startsWith(`${cleanPrefix}.git/`);
  });
}

function generateEphemeralCa(metaDir: string, certDir: string): { caKeyPath: string; caCertPath: string; caBundlePath: string } {
  const caKeyPath = join(metaDir, "ca.key");
  const caCertPath = join(certDir, "ca.crt");
  const caBundlePath = join(certDir, "ca-bundle.crt");

  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", caKeyPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-new",
      "-key",
      caKeyPath,
      "-sha256",
      "-days",
      "7",
      "-subj",
      "/CN=Agent Airial Ephemeral CA/O=Estive",
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-out",
      caCertPath,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  const systemCa = findSystemCaBundle();
  const caPem = readFileSync(caCertPath, "utf8");
  const bundle = systemCa ? `${systemCa.trimEnd()}\n\n${caPem}` : caPem;
  writeFileSync(caBundlePath, bundle, { mode: 0o644 });

  return { caKeyPath, caCertPath, caBundlePath };
}

function mintLeafCert(hostname: string, caKeyPath: string, caCertPath: string, metaDir: string): LeafCert {
  const safeName = createHash("sha256").update(hostname).digest("hex").slice(0, 12);
  const keyPath = join(metaDir, `leaf-${safeName}.key`);
  const csrPath = join(metaDir, `leaf-${safeName}.csr`);
  const extPath = join(metaDir, `leaf-${safeName}.ext`);
  const certPath = join(metaDir, `leaf-${safeName}.crt`);

  const cleanHost = hostname.replace(/^\[|\]$/g, "");
  const sanEntry = net.isIP(cleanHost) ? `IP:${cleanHost}` : `DNS:${cleanHost}`;
  writeFileSync(
    extPath,
    `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${sanEntry}\n`,
    { mode: 0o600 },
  );

  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  execFileSync("openssl", ["req", "-new", "-key", keyPath, "-subj", `/CN=${cleanHost}`, "-out", csrPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      csrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      certPath,
      "-days",
      "7",
      "-sha256",
      "-extfile",
      extPath,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  return {
    key: readFileSync(keyPath, "utf8"),
    cert: readFileSync(certPath, "utf8"),
  };
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;

  // Handle bracketed IPv6: [::1]:443
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end < 0) return null;
    const host = trimmed.slice(1, end).toLowerCase();
    const rest = trimmed.slice(end + 1);
    if (!rest) return { host, port: defaultPort };
    if (!rest.startsWith(":")) return null;
    const port = Number.parseInt(rest.slice(1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }

  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx < 0) {
    return { host: trimmed.toLowerCase(), port: defaultPort };
  }
  const host = trimmed.slice(0, colonIdx).toLowerCase();
  const port = Number.parseInt(trimmed.slice(colonIdx + 1), 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function buildInjectedHeaderValue(target: CompiledTarget): string {
  if (target.authScheme === "basic") {
    const encoded = Buffer.from(`${target.basicUser}:${target.secretValue}`, "utf8").toString("base64");
    return `${target.prefix}${encoded}`;
  }
  return `${target.prefix}${target.secretValue}`;
}

function applyAuthHeaders(
  hostname: string,
  reqUrl: string,
  incomingHeaders: http.IncomingHttpHeaders,
  targets: readonly CompiledTarget[],
): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(incomingHeaders)) {
    const lower = k.toLowerCase();
    // Strip hop-by-hop proxy headers.
    if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
    headers[lower] = v;
  }

  let matched = false;
  for (const target of targets) {
    if (!target.hostsSet.has(hostname)) continue;
    if (!matchesAllowedPath(reqUrl, target.allowedPathPrefixes)) continue;
    headers[target.header.toLowerCase()] = buildInjectedHeaderValue(target);
    matched = true;
  }

  // Never leak placeholder dummy token upstream if a request on an intercepted host did not match allowedPathPrefixes.
  if (!matched && typeof headers.authorization === "string" && headers.authorization.includes(AIRIAL_PLACEHOLDER_TOKEN)) {
    delete headers.authorization;
  }

  return headers;
}

function computeSignature(
  ruleId: string,
  httpRules: readonly HttpAuthRule[],
  extraTargets: readonly PreResolvedHttpTarget[] = [],
  extraPlaceholderEnvVars: Readonly<Record<string, string>> = {},
): string {
  return createHash("sha256")
    .update(JSON.stringify({ ruleId, httpRules, extraTargets, extraPlaceholderEnvVars }))
    .digest("hex")
    .slice(0, 16);
}

export class HttpAuthProxyManager {
  private readonly baseDir: string;
  private readonly homeDir: string;
  private readonly hostEnv: Readonly<Record<string, string | undefined>>;
  private readonly allowLoopbackUpstream: boolean;
  private readonly upstreamCa?: string;
  private readonly proxies = new Map<string, RunningHttpProxy>();
  private readonly starting = new Map<string, PendingHttpProxyStart>();

  constructor(options: HttpProxyManagerOptions = {}) {
    this.baseDir = options.baseDir ?? defaultBaseDir();
    this.homeDir = options.homeDir ?? homedir();
    this.hostEnv = options.hostEnv ?? process.env;
    this.allowLoopbackUpstream = options.allowLoopbackUpstream ?? false;
    this.upstreamCa = options.upstreamCa;
  }

  activeCount(): number {
    return this.proxies.size;
  }

  async ensureProxy(
    ruleId: string,
    httpRules: readonly HttpAuthRule[],
    airialCertDir: string,
    extraTargets: readonly PreResolvedHttpTarget[] = [],
    extraPlaceholderEnvVars: Readonly<Record<string, string>> = {},
  ): Promise<HttpProxyRuntime> {
    if (httpRules.length === 0 && extraTargets.length === 0) {
      throw new Error(`agent-airial: ensureProxy called with empty http rules for "${ruleId}"`);
    }

    const signature = computeSignature(ruleId, httpRules, extraTargets, extraPlaceholderEnvVars);
    const startKey = `${ruleId}:${signature}`;

    const existing = this.proxies.get(ruleId);
    if (existing && existing.signature === signature && existing.server.listening) {
      return this.toRuntime(existing, airialCertDir);
    }

    if (existing) {
      this.stopRule(ruleId);
    }

    for (const [key, pending] of this.starting.entries()) {
      if (pending.ruleId === ruleId && pending.signature !== signature) {
        pending.cancelled = true;
        this.starting.delete(key);
      }
    }

    const inflight = this.starting.get(startKey);
    if (inflight && !inflight.cancelled) {
      const running = await inflight.promise;
      return this.toRuntime(running, airialCertDir);
    }

    const entry: PendingHttpProxyStart = {
      ruleId,
      signature,
      cancelled: false,
      promise: Promise.resolve(null as unknown as RunningHttpProxy),
    };
    entry.promise = this.startProxy(ruleId, signature, httpRules, extraTargets, extraPlaceholderEnvVars, entry).finally(() => {
      if (this.starting.get(startKey) === entry) {
        this.starting.delete(startKey);
      }
    });
    this.starting.set(startKey, entry);
    const running = await entry.promise;
    return this.toRuntime(running, airialCertDir);
  }

  private toRuntime(running: RunningHttpProxy, airialCertDir: string): HttpProxyRuntime {
    return {
      port: running.port,
      proxyUrl: `http://127.0.0.1:${running.port}`,
      hostCertDir: running.certDir,
      airialCertDir,
      airialCaCertPath: posix.join(airialCertDir, "ca.crt"),
      airialCaBundlePath: posix.join(airialCertDir, "ca-bundle.crt"),
      placeholderEnvVars: { ...running.placeholderEnvVars },
    };
  }

  private async startProxy(
    ruleId: string,
    signature: string,
    httpRules: readonly HttpAuthRule[],
    extraTargets: readonly PreResolvedHttpTarget[],
    extraPlaceholderEnvVars: Readonly<Record<string, string>>,
    entry: PendingHttpProxyStart,
  ): Promise<RunningHttpProxy> {
    const resolved = resolveHttpAuthRules(httpRules);
    const compiledTargets: CompiledTarget[] = [
      ...resolved.targets.map((target) => ({
        hosts: target.hosts,
        header: target.header,
        prefix: target.prefix,
        authScheme: target.authScheme,
        basicUser: target.basicUser,
        allowedPathPrefixes: target.allowedPathPrefixes,
        secretValue: resolveSecretSource(target.secret, this.homeDir, this.hostEnv),
        hostsSet: new Set(target.hosts.map((h) => h.toLowerCase())),
      })),
      ...extraTargets.map((target) => ({
        ...target,
        hostsSet: new Set(target.hosts.map((h) => h.toLowerCase())),
      })),
    ];
    const mergedPlaceholderEnvVars: Record<string, string> = {
      ...extraPlaceholderEnvVars,
      ...resolved.placeholderEnvVars,
    };

    const interceptedHosts = new Set<string>();
    for (const target of compiledTargets) {
      for (const h of target.hostsSet) interceptedHosts.add(h);
    }

    const rootDir = join(this.baseDir, `rule-${signature}`);
    const metaDir = join(rootDir, "meta");
    const certDir = join(rootDir, "certs");
    rmSync(rootDir, { recursive: true, force: true });
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    mkdirSync(certDir, { recursive: true, mode: 0o700 });

    const { caKeyPath, caCertPath } = generateEphemeralCa(metaDir, certDir);
    const leafCache = new Map<string, LeafCert>();
    const getLeafCert = (hostname: string): LeafCert => {
      let cached = leafCache.get(hostname);
      if (!cached) {
        cached = mintLeafCert(hostname, caKeyPath, caCertPath, metaDir);
        leafCache.set(hostname, cached);
      }
      return cached;
    };

    const sockets = new Set<net.Socket>();
    const allowLoopback = this.allowLoopbackUpstream;
    const upstreamCa = this.upstreamCa;

    const forwardHttpRequest = (
      protocol: "http:" | "https:",
      targetHost: string,
      targetPort: number,
      clientReq: http.IncomingMessage,
      clientRes: http.ServerResponse,
    ) => {
      if (!allowLoopback && isForbiddenHostname(targetHost)) {
        clientRes.writeHead(403, { "Content-Type": "text/plain" });
        clientRes.end("Blocked destination");
        return;
      }

      const rawUrl = clientReq.url ?? "/";
      let path = rawUrl;
      if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
        try {
          const parsed = new URL(rawUrl);
          path = `${parsed.pathname}${parsed.search}`;
        } catch {
          clientRes.writeHead(400, { "Content-Type": "text/plain" });
          clientRes.end("Invalid URL");
          return;
        }
      }

      const headers = applyAuthHeaders(targetHost, path, clientReq.headers, compiledTargets);
      const reqOptions: https.RequestOptions = {
        hostname: targetHost,
        port: targetPort,
        method: clientReq.method,
        path,
        headers,
        ...(protocol === "https:" ? { servername: net.isIP(targetHost) ? undefined : targetHost } : {}),
        ...(protocol === "https:" && upstreamCa ? { ca: upstreamCa } : {}),
      };

      const upstreamReq = (protocol === "https:" ? https : http).request(reqOptions, (upstreamRes) => {
        if (!clientRes.headersSent) {
          clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        }
        upstreamRes.pipe(clientRes);
      });

      upstreamReq.on("socket", (sock) => {
        const checkAddr = () => {
          if (!allowLoopback && isForbiddenUpstreamAddress(sock.remoteAddress)) {
            upstreamReq.destroy(new Error("Blocked loopback/link-local upstream address"));
          }
        };
        if (sock.remoteAddress) {
          checkAddr();
        } else {
          sock.once("connect", checkAddr);
        }
      });

      upstreamReq.on("error", (err) => {
        if (!clientRes.headersSent) {
          const status = err.message.includes("Blocked") ? 403 : 502;
          clientRes.writeHead(status, { "Content-Type": "text/plain" });
          clientRes.end(`Proxy upstream error: ${err.message}`);
        } else {
          clientRes.destroy();
        }
      });

      clientReq.pipe(upstreamReq);
    };

    const server = http.createServer((clientReq, clientRes) => {
      const rawUrl = clientReq.url ?? "";
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        clientRes.writeHead(400, { "Content-Type": "text/plain" });
        clientRes.end("Bad proxy request");
        return;
      }
      const host = parsed.hostname.toLowerCase();
      const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
      const protocol = parsed.protocol === "https:" ? "https:" : "http:";
      forwardHttpRequest(protocol, host, port, clientReq, clientRes);
    });

    server.on("connection", (sock) => {
      sockets.add(sock);
      sock.once("close", () => sockets.delete(sock));
    });

    server.on("connect", (req, clientSocket, head) => {
      const rawSocket = clientSocket as net.Socket;
      sockets.add(rawSocket);
      rawSocket.once("close", () => sockets.delete(rawSocket));

      const authority = parseAuthority(req.url ?? "", 443);
      if (!authority) {
        rawSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
      }
      const { host, port } = authority;

      if (!allowLoopback && isForbiddenHostname(host)) {
        rawSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }

      if (!interceptedHosts.has(host)) {
        // Pure TCP passthrough for non-credentialed domains (zero TLS interception).
        const upstream = net.connect(port, host, () => {
          if (!allowLoopback && isForbiddenUpstreamAddress(upstream.remoteAddress)) {
            upstream.destroy();
            rawSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
            return;
          }
          rawSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(rawSocket);
          rawSocket.pipe(upstream);
        });
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream));
        upstream.on("error", () => {
          if (!rawSocket.destroyed) rawSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        });
        rawSocket.on("error", () => upstream.destroy());
        return;
      }

      // Selective TLS termination for configured credential host.
      let leaf: LeafCert;
      try {
        leaf = getLeafCert(host);
      } catch {
        rawSocket.end("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        return;
      }

      rawSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        rawSocket.unshift(head);
      }
      const tlsSocket = new tls.TLSSocket(rawSocket, {
        isServer: true,
        key: leaf.key,
        cert: leaf.cert,
        ALPNProtocols: ["http/1.1"],
      });
      sockets.add(tlsSocket);
      tlsSocket.once("close", () => sockets.delete(tlsSocket));
      tlsSocket.on("error", () => tlsSocket.destroy());

      const mitmHttpServer = http.createServer((innerReq, innerRes) => {
        forwardHttpRequest("https:", host, port, innerReq, innerRes);
      });
      mitmHttpServer.emit("connection", tlsSocket);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });

      if (entry.cancelled) {
        throw new Error(`agent-airial: HTTP auth proxy start cancelled for rule "${ruleId}"`);
      }

      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        throw new Error(`agent-airial: HTTP auth proxy failed to bind port for rule "${ruleId}"`);
      }

      const running: RunningHttpProxy = {
        signature,
        rootDir,
        certDir,
        port: addr.port,
        server,
        sockets,
        placeholderEnvVars: mergedPlaceholderEnvVars,
      };
      this.proxies.set(ruleId, running);
      return running;
    } catch (error) {
      server.close();
      for (const s of sockets) s.destroy();
      rmSync(rootDir, { recursive: true, force: true });
      throw error;
    }
  }

  stopRule(ruleId: string): void {
    for (const [key, pending] of this.starting.entries()) {
      if (pending.ruleId === ruleId) {
        pending.cancelled = true;
        this.starting.delete(key);
      }
    }
    const running = this.proxies.get(ruleId);
    if (!running) return;
    this.proxies.delete(ruleId);
    for (const s of running.sockets) s.destroy();
    running.sockets.clear();
    try {
      running.server.close();
    } catch {
      // Ignore already closed server.
    }
    rmSync(running.rootDir, { recursive: true, force: true });
  }

  reconcile(rules: readonly ResolvedAirialRule[]): void {
    const activeRuleIds = new Set<string>();
    const staticSignatures = new Map<string, string>();
    for (const rule of rules) {
      if (!rule.enabled || rule.unshareNet) continue;
      const hasBitwarden = rule.bitwarden.folderIds.length > 0 || rule.bitwarden.itemIds.length > 0;
      if (rule.http.length > 0 || hasBitwarden) {
        activeRuleIds.add(rule.id);
        if (!hasBitwarden) {
          staticSignatures.set(rule.id, computeSignature(rule.id, rule.http));
        }
      }
    }

    for (const [key, pending] of this.starting.entries()) {
      if (!activeRuleIds.has(pending.ruleId)) {
        pending.cancelled = true;
        this.starting.delete(key);
      }
    }

    for (const [ruleId, running] of [...this.proxies.entries()]) {
      if (!activeRuleIds.has(ruleId)) {
        this.stopRule(ruleId);
        continue;
      }
      const staticSig = staticSignatures.get(ruleId);
      if (staticSig !== undefined && staticSig !== running.signature) {
        this.stopRule(ruleId);
      }
    }
  }

  stopAll(): void {
    for (const pending of this.starting.values()) {
      pending.cancelled = true;
    }
    this.starting.clear();
    for (const ruleId of [...this.proxies.keys()]) {
      this.stopRule(ruleId);
    }
  }
}
