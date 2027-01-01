import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type PaseoApi, createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";

export type LocalDaemonClient = ReturnType<typeof createHostClient>;

export interface LocalDaemonConnection {
  paseo: PaseoApi;
  daemonClient: LocalDaemonClient;
  close(): Promise<void>;
}

export function readLocalOwnerEndpoint(paseoHome: string): string | undefined {
  const pidPath = join(paseoHome, "paseo.pid");
  if (!existsSync(pidPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(pidPath, "utf8")) as { ownerEndpoint?: unknown };
    if (typeof parsed.ownerEndpoint === "string" && parsed.ownerEndpoint.trim().length > 0) {
      return parsed.ownerEndpoint.trim();
    }
  } catch {
    // Ignore unreadable or legacy non-JSON pid files.
  }
  return undefined;
}

export function readLocalListenTarget(paseoHome: string): string {
  const ownerEndpoint = readLocalOwnerEndpoint(paseoHome);
  if (ownerEndpoint) return ownerEndpoint;
  const configPath = join(paseoHome, "config.json");
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { daemon?: { listen?: string } };
      const listen = parsed.daemon?.listen?.split(",")[0]?.trim();
      if (listen) return listen;
    } catch {
      // Fall back to default loopback listen address.
    }
  }
  return "127.0.0.1:6767";
}

export interface ConnectLocalPaseoOptions {
  paseoHome?: string;
  clientId?: string;
}

export async function connectLocalPaseo(paseoHomeOrOptions: string | ConnectLocalPaseoOptions = {}): Promise<LocalDaemonConnection> {
  const opts: ConnectLocalPaseoOptions = typeof paseoHomeOrOptions === "string" ? { paseoHome: paseoHomeOrOptions } : paseoHomeOrOptions;
  const paseoHome = opts.paseoHome ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  const target = readLocalListenTarget(paseoHome);
  const daemonClient = createHostClient(target, {
    clientId: opts.clientId ?? "paseo-plugin-estive",
  });
  await daemonClient.connect();
  const paseo = createPaseoApi(daemonClient);
  return {
    paseo,
    daemonClient,
    async close() {
      await paseo.dispose().catch(() => {});
      await daemonClient.close().catch(() => {});
    },
  };
}
