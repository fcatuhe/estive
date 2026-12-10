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

function readLocalListenTarget(paseoHome: string): string {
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

function readLocalCredential(paseoHome: string): string | undefined {
  const credPath = join(paseoHome, "local-credential");
  if (!existsSync(credPath)) return undefined;
  try {
    const token = readFileSync(credPath, "utf8").trim();
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

export async function connectLocalPaseo(
  paseoHome: string = process.env.PASEO_HOME ?? join(homedir(), ".paseo"),
): Promise<LocalDaemonConnection> {
  const target = readLocalListenTarget(paseoHome);
  const daemonClient = createHostClient(target, {
    clientId: "paseo-plugin-estive-telegram",
    localCredential: () => readLocalCredential(paseoHome),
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
