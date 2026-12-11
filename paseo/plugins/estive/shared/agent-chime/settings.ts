import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const chimeSettingsSchema = z.object({
  pinnedWorkspacesOnly: z.boolean().default(false),
});

export type ChimeSettings = z.infer<typeof chimeSettingsSchema>;

export const DEFAULT_CHIME_SETTINGS: ChimeSettings = chimeSettingsSchema.parse({});

export const chimeSettings = defineSettings({
  id: "chime",
  scope: "host",
  version: 1,
  schema: chimeSettingsSchema,
});

export const chimeSettingsEvents = defineSubscription({
  name: "estive.chime.settings",
  input: z.object({}),
  event: chimeSettingsSchema,
});
