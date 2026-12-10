import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export const PASEO_STT_PCM_FORMAT = "audio/pcm;rate=16000;bits=16";
// 1 second of 16 kHz 16-bit mono PCM = 32,000 bytes (keeps WebSocket frames compact).
export const PCM_CHUNK_BYTES = 32_000;
export const MAX_AUDIO_INPUT_BYTES = 20 * 1024 * 1024;

export interface PaseoDictationClient {
  startDictationStream(dictationId: string, format: string): Promise<void>;
  sendDictationStreamChunk(dictationId: string, seq: number, audio: string, format: string): void;
  finishDictationStream(dictationId: string, finalSeq: number): Promise<{ dictationId: string; text: string }>;
  cancelDictationStream?: (dictationId: string) => void;
}

/**
 * Decodes any Telegram voice/audio/video_note container (OGG/Opus, MP3, M4A, MP4)
 * into raw 16 kHz mono signed 16-bit little-endian PCM in memory using ffmpeg.
 */
export function decodeAudioToPcm16(input: Buffer, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdoutChunks: Buffer[] = [];
    let stderrText = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = () => {
      proc.kill("SIGTERM");
      finish(() => reject(new Error("Audio decode aborted")));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    proc.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderrText += chunk.toString();
    });
    proc.once("error", (error) => {
      finish(() => reject(new Error(`ffmpeg failed to start: ${error.message}`)));
    });
    proc.once("close", (code) => {
      if (code === 0) {
        finish(() => resolve(Buffer.concat(stdoutChunks)));
      } else {
        finish(() => reject(new Error(`ffmpeg exited with code ${code}${stderrText ? `: ${stderrText.trim()}` : ""}`)));
      }
    });

    proc.stdin.once("error", () => {
      // Ignore EPIPE if ffmpeg exits early; close handler reports the real stderr.
    });
    proc.stdin.end(input);
  });
}

export async function transcribePcmViaPaseo(
  client: PaseoDictationClient,
  pcm16: Buffer,
  options: { dictationId?: string; chunkBytes?: number } = {},
): Promise<string> {
  if (pcm16.length === 0) return "";
  const dictationId = options.dictationId ?? randomUUID();
  const chunkBytes = Math.max(2, options.chunkBytes ?? PCM_CHUNK_BYTES);

  await client.startDictationStream(dictationId, PASEO_STT_PCM_FORMAT);
  try {
    let seq = 0;
    for (let offset = 0; offset < pcm16.length; offset += chunkBytes) {
      const slice = pcm16.subarray(offset, Math.min(offset + chunkBytes, pcm16.length));
      client.sendDictationStreamChunk(dictationId, seq, slice.toString("base64"), PASEO_STT_PCM_FORMAT);
      seq += 1;
    }
    const final = await client.finishDictationStream(dictationId, seq - 1);
    return final.text.trim();
  } catch (error) {
    try {
      client.cancelDictationStream?.(dictationId);
    } catch {
      // Best-effort cancellation.
    }
    throw error;
  }
}

export async function transcribeAudioViaPaseo(
  client: PaseoDictationClient,
  audioInput: Buffer | ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<string> {
  if (Buffer.isBuffer(audioInput)) {
    if (audioInput.length === 0) return "";
    if (audioInput.length > MAX_AUDIO_INPUT_BYTES) {
      throw new Error(`Audio attachment exceeds ${Math.round(MAX_AUDIO_INPUT_BYTES / (1024 * 1024))} MB limit`);
    }
  }
  const dictationId = randomUUID();
  await client.startDictationStream(dictationId, PASEO_STT_PCM_FORMAT);

  let seq = 0;
  let pending: Buffer = Buffer.alloc(0);

  const flushCompleteChunks = (flushRemainder: boolean) => {
    while (pending.length >= PCM_CHUNK_BYTES) {
      const slice = pending.subarray(0, PCM_CHUNK_BYTES);
      pending = pending.subarray(PCM_CHUNK_BYTES);
      client.sendDictationStreamChunk(dictationId, seq, slice.toString("base64"), PASEO_STT_PCM_FORMAT);
      seq += 1;
    }
    if (flushRemainder && pending.length > 0) {
      client.sendDictationStreamChunk(dictationId, seq, pending.toString("base64"), PASEO_STT_PCM_FORMAT);
      pending = Buffer.alloc(0);
      seq += 1;
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(
        "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"],
        { stdio: ["pipe", "pipe", "pipe"] },
      );

      let stderrText = "";
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        fn();
      };

      const onAbort = () => {
        proc.kill("SIGTERM");
        finish(() => reject(new Error("Audio decode aborted")));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      proc.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        try {
          pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
          flushCompleteChunks(false);
        } catch (error) {
          proc.kill("SIGTERM");
          finish(() => reject(error instanceof Error ? error : new Error(String(error))));
        }
      });
      proc.stderr.on("data", (chunk: Buffer | string) => {
        stderrText += chunk.toString();
      });
      proc.once("error", (error) => {
        finish(() => reject(new Error(`ffmpeg failed to start: ${error.message}`)));
      });
      proc.once("close", (code) => {
        if (settled) return;
        if (code === 0) {
          try {
            flushCompleteChunks(true);
            finish(() => resolve());
          } catch (error) {
            finish(() => reject(error instanceof Error ? error : new Error(String(error))));
          }
        } else {
          finish(() => reject(new Error(`ffmpeg exited with code ${code}${stderrText ? `: ${stderrText.trim()}` : ""}`)));
        }
      });

      proc.stdin.once("error", () => {});
      if (Buffer.isBuffer(audioInput)) {
        proc.stdin.end(audioInput);
      } else {
        void (async () => {
          const reader = audioInput.getReader();
          let totalBytes = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (settled) break;
              totalBytes += value.byteLength;
              if (totalBytes > MAX_AUDIO_INPUT_BYTES) {
                throw new Error(`Audio attachment exceeds ${Math.round(MAX_AUDIO_INPUT_BYTES / (1024 * 1024))} MB limit`);
              }
              if (!proc.stdin.write(value)) {
                await new Promise<void>((res) => proc.stdin.once("drain", res));
              }
            }
            if (!settled) proc.stdin.end();
          } catch (error) {
            proc.kill("SIGTERM");
            finish(() => reject(error instanceof Error ? error : new Error(String(error))));
          } finally {
            reader.releaseLock();
          }
        })();
      }
    });

    if (seq === 0) {
      try {
        client.cancelDictationStream?.(dictationId);
      } catch {
        // Ignore cancel failure on empty audio.
      }
      return "";
    }

    const final = await client.finishDictationStream(dictationId, seq - 1);
    return final.text.trim();
  } catch (error) {
    try {
      client.cancelDictationStream?.(dictationId);
    } catch {
      // Best-effort cancellation.
    }
    throw error;
  }
}
