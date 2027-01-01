import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const tone = z.enum(["default", "ok", "warning", "danger"]);

const usageWindow = z.object({
  id: z.string(),
  label: z.string(),
  shortLabel: z.string().optional(),
  summary: z.boolean().optional(),
  usedPct: z.number().nullable().optional(),
  remainingPct: z.number().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  durationSeconds: z.number().optional(),
  runsOutAt: z.string().nullable().optional(),
  shortfallPct: z.number().nullable().optional(),
  tone: tone.optional(),
});

const balance = z.object({
  id: z.string(),
  label: z.string(),
  shortLabel: z.string().optional(),
  used: z.number().nullable().optional(),
  remaining: z.number().nullable().optional(),
  limit: z.number().nullable().optional(),
  unit: z.enum(["usd", "credits", "requests", "tokens"]),
  resetsAt: z.string().nullable().optional(),
  tone: tone.optional(),
});

const detail = z.object({ id: z.string(), label: z.string(), value: z.string(), tone: tone.optional() });

const availableReport = z.object({
  status: z.literal("available"),
  planLabel: z.string().optional(),
  observedAt: z.string().optional(),
  windows: z.array(usageWindow),
  balances: z.array(balance).optional(),
  details: z.array(detail).optional(),
});

const problem = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("expired"), expiresAt: z.string(), refreshedBy: z.string().optional() }),
  z.object({ kind: z.literal("rejected"), status: z.number(), refreshedBy: z.string().optional() }),
  z.object({ kind: z.literal("no_quota"), detail: z.string() }),
]);

const errorReport = z.object({
  status: z.literal("error"),
  error: z.string(),
  retryAt: z.string().optional(),
});

const failedReport = z.discriminatedUnion("status", [z.object({ status: z.literal("unavailable"), problem }), errorReport]);

const entryReport = z.discriminatedUnion("status", [
  availableReport,
  z.object({ status: z.literal("unavailable"), problem }),
  errorReport,
  z.object({ status: z.literal("not_fetched") }),
]);

const refreshMode = z.enum(["automatic", "manual"]);

const refreshDeferred = z.object({
  reason: z.string(),
  retryAt: z.string(),
});

const providerInstanceRef = z.object({
  id: z.string(),
  label: z.string(),
});

export const usageEntry = z.object({
  id: z.string(),
  sourceId: z.string(),
  sourceLabel: z.string(),
  providerInstances: z.array(providerInstanceRef).optional(),
  icon: z.string().optional(),
  account: z.object({ label: z.string().optional() }),
  fetchedAt: z.string(),
  successfulAt: z.string().optional(),
  defaultEnabled: z.boolean().optional(),
  refresh: refreshMode.optional(),
  refreshDeferred: refreshDeferred.optional(),
  report: entryReport,
  lastSuccessful: z.object({ fetchedAt: z.string(), report: availableReport }).optional(),
  loginErrors: z.array(z.object({ harness: z.string(), report: failedReport })).optional(),
});

export const usageEntries = z.array(usageEntry);

export type UsageEntry = z.infer<typeof usageEntry> & {
  /** A refresh failed while this reading was cached. */
  forecastStale?: true;
  /** The user explicitly refreshed this report while its automatic refresh was deferred. */
  deferredRefreshAcknowledged?: true;
};
export type UsageReport = z.infer<typeof entryReport>;
export type AvailableUsageReport = z.infer<typeof availableReport>;
export type UsageWindow = z.infer<typeof usageWindow>;
export type UsageBalance = z.infer<typeof balance>;
export type UsageBalanceUnit = UsageBalance["unit"];
export type UsageTone = z.infer<typeof tone>;
export type UsageProblem = z.infer<typeof problem>;

export const listUsage = defineRpc({
  name: "usage.list",
  permissions: ["workspace.read"],
  input: z.object({ refresh: z.boolean(), serverId: z.string().optional() }),
  output: z.object({ entries: usageEntries }),
});

export const readReport = defineRpc({
  name: "usage.report",
  permissions: ["workspace.read"],
  input: z.object({ id: z.string(), serverId: z.string().optional() }),
  output: z.object({ entry: usageEntry.nullable() }),
});
