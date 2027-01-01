import { readFile, stat } from "node:fs/promises";
import type { PaseoApi } from "@getpaseo/client";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type { ResolvedFallbackTarget } from "../../shared/model-fallback/settings.ts";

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

export class SdkFallbackExecutor implements FallbackExecutor {
  private readonly paseo: PaseoApi;

  constructor(paseo: PaseoApi) {
    this.paseo = paseo;
  }

  async switchModelSameProvider(agentId: string, target: ResolvedFallbackTarget): Promise<void> {
    await this.paseo.agents.ref(agentId).applyConfig(
      {
        model: target.model ?? null,
        ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
        ...(target.modeId ? { modeId: target.modeId } : {}),
      },
      { expectedProvider: target.provider },
    );
  }

  async switchProviderInSession(
    agentId: string,
    target: ResolvedFallbackTarget,
    prompt: string,
    images?: ReplayImagePayload[],
  ): Promise<void> {
    await this.paseo.agents.ref(agentId).send(prompt, {
      providerSwitch: {
        provider: target.provider,
        model: target.model ?? null,
        ...(target.modeId ? { modeId: target.modeId } : {}),
        ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
      },
      ...(images && images.length > 0 ? { images } : {}),
      activeTurnBehavior: "queue",
    });
  }

  async close(): Promise<void> {}
}
