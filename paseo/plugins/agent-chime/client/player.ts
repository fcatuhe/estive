import type { ChimeKind } from "../shared/chime.ts";
import { CHIME_MIME_TYPE, CHIMES } from "./chimes.ts";

export type AudioSource = { base64: string; mimeType: string };
export type PlayAudio = (source: AudioSource) => Promise<void>;

export function chimeSource(kind: ChimeKind): AudioSource {
  return { base64: CHIMES[kind], mimeType: CHIME_MIME_TYPE };
}

export function createChimePlayer(playAudio: PlayAudio, options: { minGapMs?: number; now?: () => number } = {}) {
  const minGapMs = options.minGapMs ?? 200;
  const now = options.now ?? (() => Date.now());
  let lastPlayedAt = -Infinity;

  return (kind: ChimeKind): void => {
    const timestamp = now();
    if (timestamp - lastPlayedAt < minGapMs) return;
    lastPlayedAt = timestamp;
    void playAudio(chimeSource(kind)).catch(() => {});
  };
}
