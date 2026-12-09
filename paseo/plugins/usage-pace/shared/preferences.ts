import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const windowPin = z.object({ sourceId: z.string(), windowId: z.string() });
const balancePin = z.object({ sourceId: z.string(), balanceId: z.string() });
const pin = z.union([windowPin, balancePin]);

export const usagePreferences = defineSettings({
  id: "usage",
  scope: "device",
  version: 1,
  schema: z.object({
    displayAs: z.enum(["used", "remaining"]).default("used"),
    pins: z.array(pin).nullable().default(null),
    serverId: z.string().nullable().default(null),
    cardOrder: z.array(z.string()).default([]),
    cardVisibility: z.record(z.string(), z.boolean()).default({}),
    summaryLines: z.union([z.literal(1), z.literal(2)]).default(1),
  }),
});

export type UsagePreferences = z.infer<typeof usagePreferences.schema>;
export type UsageDisplayAs = UsagePreferences["displayAs"];
export type UsageWindowPin = z.infer<typeof windowPin>;
export type UsageBalancePin = z.infer<typeof balancePin>;
export type UsagePin = z.infer<typeof pin>;
export type UsageSummaryLines = UsagePreferences["summaryLines"];

export const DEFAULT_USAGE_PREFERENCES: UsagePreferences = {
  displayAs: "used",
  pins: null,
  serverId: null,
  cardOrder: [],
  cardVisibility: {},
  summaryLines: 1,
};
