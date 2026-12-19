import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_REMOTE_DISPLAY = ":99";
export const DISPLAY_PATTERN = /^:\d{1,3}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function normalizeDisplay(display?: string): string {
  const value = (display ?? DEFAULT_REMOTE_DISPLAY).trim();
  if (!DISPLAY_PATTERN.test(value)) {
    throw new Error(`Invalid X11 display: ${value}`);
  }
  return value;
}

export function displayNumber(display: string): number {
  return Number.parseInt(normalizeDisplay(display).slice(1), 10);
}

export function encodeSessionBytes(sessionId: string, payload: Uint8Array): Uint8Array {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`Invalid remote-screen session id: ${sessionId}`);
  }
  const idLen = sessionId.length;
  const frame = new Uint8Array(1 + idLen + payload.byteLength);
  frame[0] = idLen;
  for (let i = 0; i < idLen; i += 1) {
    frame[1 + i] = sessionId.charCodeAt(i);
  }
  frame.set(payload, 1 + idLen);
  return frame;
}

export function decodeSessionBytes(frame: Uint8Array): { sessionId: string; payload: Uint8Array } | null {
  if (frame.byteLength < 2) return null;
  const idLen = frame[0];
  if (idLen < 1 || idLen > 64 || frame.byteLength < 1 + idLen) return null;
  let sessionId = "";
  for (let i = 0; i < idLen; i += 1) {
    sessionId += String.fromCharCode(frame[1 + i]);
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;
  return {
    sessionId,
    payload: frame.subarray(1 + idLen),
  };
}

export function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export const remoteScreenControlEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("connected"), display: z.string() }),
  z.object({ type: z.literal("status"), message: z.string() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

export type RemoteScreenControlEvent = z.infer<typeof remoteScreenControlEventSchema>;

export const remoteScreenStream = defineSubscription({
  name: "remote-screen.stream",
  input: z.object({
    sessionId: z.string().regex(SESSION_ID_PATTERN),
    display: z.string().regex(DISPLAY_PATTERN).optional(),
  }),
  event: z.union([z.instanceof(Uint8Array), remoteScreenControlEventSchema]),
});

export const remoteScreenSendRpc = defineRpc({
  name: "remote-screen.send",
  input: z.instanceof(Uint8Array),
  output: z.object({ ok: z.boolean() }),
});

export const remoteScreenStatusSchema = z.object({
  supported: z.boolean(),
  display: z.string(),
  displayRunning: z.boolean(),
  x11vncAvailable: z.boolean(),
  xvfbAvailable: z.boolean(),
  browserBinary: z.string().nullable(),
  browserRunning: z.boolean(),
  activeViewers: z.number().int().nonnegative(),
});

export type RemoteScreenStatus = z.infer<typeof remoteScreenStatusSchema>;

export const remoteScreenStatusRpc = defineRpc({
  name: "remote-screen.status",
  input: z.object({
    display: z.string().regex(DISPLAY_PATTERN).optional(),
  }),
  output: remoteScreenStatusSchema,
});

export const remoteScreenActionRpc = defineRpc({
  name: "remote-screen.action",
  input: z.object({
    action: z.enum(["ensure-display", "launch-browser", "restart-vnc"]),
    display: z.string().regex(DISPLAY_PATTERN).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
  }),
});
