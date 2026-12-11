import { readFile, stat } from "node:fs/promises";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type { ResolvedFallbackTarget } from "../../shared/model-fallback/settings.ts";
import { type LocalDaemonClient, type LocalDaemonConnection, connectLocalPaseo } from "../local-paseo.ts";

const MAX_REPLAY_IMAGE_BYTES = 20 * 1024 * 1024;

export interface ReplayImagePayload {
  data: string;
  mimeType: string;
}

export interface FallbackExecutor {
  switchModelSameProvider(agentId: string, target: ResolvedFallbackTarget): Promise<void>;
  switchProviderInSession(agentId: string, target: ResolvedFallbackTarget, prompt: string, images?: ReplayImagePayload[]): Promise<void>;
  close(): Promise<void>;
}

export async function loadReplayImages(images: readonly UploadedImage[] | undefined): Promise<ReplayImagePayload[] | undefined> {
  if (!images || images.length === 0) return undefined;
  const loaded: ReplayImagePayload[] = [];
  for (const image of images) {
    try {
      const info = await stat(image.path);
      if (!info.isFile() || info.size <= 0 || info.size > MAX_REPLAY_IMAGE_BYTES) continue;
      const bytes = await readFile(image.path);
      loaded.push({
        data: bytes.toString("base64"),
        mimeType: image.mimeType,
      });
    } catch {
      // Skip missing or unreadable image files rather than aborting fallback.
    }
  }
  return loaded.length > 0 ? loaded : undefined;
}

function isReconnectableTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /closed|disconnect|not connected|socket|econn|broken pipe|transport|timed out/i.test(message);
}

export class LocalFallbackExecutor implements FallbackExecutor {
  private readonly paseoHome?: string;
  private connPromise: Promise<LocalDaemonConnection> | null = null;
  private conn: LocalDaemonConnection | null = null;

  constructor(paseoHome?: string) {
    this.paseoHome = paseoHome;
  }

  private async getClient(): Promise<LocalDaemonClient> {
    if (this.conn) return this.conn.daemonClient;
    if (!this.connPromise) {
      this.connPromise = connectLocalPaseo({
        ...(this.paseoHome ? { paseoHome: this.paseoHome } : {}),
        clientId: "paseo-plugin-estive-fallback",
      }).then((conn) => {
        this.conn = conn;
        return conn;
      });
    }
    try {
      const conn = await this.connPromise;
      return conn.daemonClient;
    } catch (error) {
      this.connPromise = null;
      throw error;
    }
  }

  private async resetConnection(): Promise<void> {
    const inflight = this.connPromise;
    this.connPromise = null;
    if (inflight) {
      const conn = await inflight.catch(() => null);
      if (conn && conn !== this.conn) {
        await conn.close().catch(() => {});
      }
    }
    if (this.conn) {
      const current = this.conn;
      this.conn = null;
      await current.close().catch(() => {});
    }
  }

  private async withClient<T>(fn: (client: LocalDaemonClient) => Promise<T>): Promise<T> {
    try {
      const client = await this.getClient();
      return await fn(client);
    } catch (error) {
      if (!isReconnectableTransportError(error)) throw error;
      await this.resetConnection();
      const client = await this.getClient();
      return await fn(client);
    }
  }

  async switchModelSameProvider(agentId: string, target: ResolvedFallbackTarget): Promise<void> {
    await this.withClient(async (client) => {
      await client.setAgentModel(agentId, target.model ?? null, { expectedProvider: target.provider });
      if (target.thinkingOptionId) {
        await client.setAgentThinkingOption(agentId, target.thinkingOptionId, { expectedProvider: target.provider });
      }
      if (target.modeId) {
        await client.setAgentMode(agentId, target.modeId, { expectedProvider: target.provider });
      }
    });
  }

  async switchProviderInSession(
    agentId: string,
    target: ResolvedFallbackTarget,
    prompt: string,
    images?: ReplayImagePayload[],
  ): Promise<void> {
    await this.withClient(async (client) => {
      await client.switchAgentProvider(agentId, {
        provider: target.provider,
        model: target.model ?? null,
        ...(target.modeId ? { modeId: target.modeId } : {}),
        ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
        text: prompt,
        ...(images && images.length > 0 ? { images } : {}),
        activeTurnBehavior: "queue",
      });
    });
  }

  async close(): Promise<void> {
    await this.resetConnection();
  }
}
