import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const themeColorsSchema = z.object({
  background: z.string(),
  foreground: z.string(),
  raised: z.string(),
  control: z.string(),
  border: z.string(),
  accent: z.string(),
  mutedForeground: z.string(),
  ring: z.string(),
  sidebar: z.string(),
  sidebarHover: z.string(),
  sidebarSelected: z.string(),
  surface3: z.string(),
  surface4: z.string(),
  foregroundExtraMuted: z.string(),
});
export type ThemeColors = z.infer<typeof themeColorsSchema>;

export const omarchyThemeSnapshot = z.discriminatedUnion("available", [
  z.object({
    available: z.literal(true),
    themeName: z.string(),
    generation: z.string().nullable(),
    appearance: z.enum(["light", "dark"]),
    colors: themeColorsSchema,
  }),
  z.object({
    available: z.literal(false),
    themeName: z.null(),
    generation: z.null(),
    appearance: z.null(),
    colors: z.null(),
  }),
]);
export type OmarchyThemeSnapshot = z.infer<typeof omarchyThemeSnapshot>;

export const omarchyThemeEvents = defineSubscription({
  name: "omarchy.theme",
  permissions: ["daemon.read"],
  input: z.object({}),
  event: omarchyThemeSnapshot,
});
