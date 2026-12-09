import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const chimeKind = z.enum(["done", "request"]);
export type ChimeKind = z.infer<typeof chimeKind>;

export const chimeEvent = z.object({
  kind: chimeKind,
  agentId: z.string(),
});
export type ChimeEvent = z.infer<typeof chimeEvent>;

export const chimeEvents = defineSubscription({
  name: "chime.events",
  input: z.object({}),
  event: chimeEvent,
});
