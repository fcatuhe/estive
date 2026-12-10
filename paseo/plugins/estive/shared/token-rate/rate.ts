import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const TOKEN_RATE_TIMELINE_KIND = "token-rate";
export const TOKEN_RATE_TIMELINE_VERSION = 1;

export const turnPhaseSchema = z.enum(["idle", "running", "completed", "failed", "canceled"]);

export const timelineRowSchema = z.object({
  tokPerSec: z.number().nullable(),
  ttftMs: z.number().nullable(),
  decodeMs: z.number(),
  toolWaitMs: z.number(),
  userWaitMs: z.number(),
  durationMs: z.number(),
  outputTokens: z.number(),
  inputTokens: z.number().nullable(),
  cachedTokens: z.number().nullable(),
  cacheHitRatio: z.number().nullable(),
  steps: z.number(),
  estimated: z.boolean(),
  model: z.string().nullable(),
  thinking: z.string().nullable().default(null),
});

export const turnRateSchema = timelineRowSchema.extend({
  turnId: z.string().nullable(),
  phase: turnPhaseSchema,
  startedAt: z.number().nullable(),
  liveTokPerSec: z.number().nullable(),
  tooling: z.boolean(),
  waiting: z.boolean(),
});

export type TurnPhase = z.infer<typeof turnPhaseSchema>;
export type TimelineRow = z.infer<typeof timelineRowSchema>;
export type TurnRate = z.infer<typeof turnRateSchema>;

export const tokenRateSubscription = defineSubscription({
  name: "rate.watch",
  input: z.object({ agentId: z.string() }),
  event: turnRateSchema,
});
