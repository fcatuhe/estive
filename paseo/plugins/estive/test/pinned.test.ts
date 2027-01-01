import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acknowledgeDeferredRefresh,
  applyPushedReport,
  nextUsagePollDelayMs,
  resolveUsageHostId,
  resolveUsageModalHostId,
  resolveUsageReport,
  resolveUsageView,
} from "../client/usage-pace/model.ts";
import { formatUsageAccountName, formatUsageSourceName } from "../client/usage-pace/format.ts";
import { blend } from "../client/usage-pace/palette.ts";
import {
  choosePinnedUsageLayout,
  compactShortLabel,
  resolvePinnedUsage,
  resolveUsageSidebarItem,
  usageSummaryRowLines,
} from "../client/usage-pace/pinned.ts";
import { moveUsageCard, setUsageCardOn, toggleUsagePin } from "../client/usage-pace/preferences.ts";
import { usageSourceTags } from "../client/usage-pace/source-tags.ts";
import { ANTIGRAVITY_REFRESH_TTL_MS, shouldAutoRefreshAntigravity } from "../server/usage-pace/usage.ts";
import { DEFAULT_USAGE_PREFERENCES, type UsagePreferences } from "../shared/usage-pace/preferences.ts";
import { type UsageEntry, type UsageWindow, usageEntries } from "../shared/usage-pace/usage.ts";

const now = Date.parse("2026-10-30T12:00:00Z");

function report(input: {
  sourceId: string;
  sourceLabel: string;
  account?: string;
  defaultEnabled?: boolean;
  windows: UsageWindow[];
  balances?: NonNullable<Extract<UsageEntry["report"], { status: "available" }>["balances"]>;
}): UsageEntry {
  return {
    id: `${input.sourceId}:${input.account ?? "default"}`,
    account: input.account ? { label: input.account } : {},
    fetchedAt: "2026-10-30T11:55:00.000Z",
    successfulAt: "2026-10-30T11:55:00.000Z",
    sourceId: input.sourceId,
    sourceLabel: input.sourceLabel,
    ...(input.defaultEnabled !== undefined ? { defaultEnabled: input.defaultEnabled } : {}),
    report: { status: "available", windows: input.windows, balances: input.balances },
  };
}

const claude = report({
  sourceId: "claude",
  sourceLabel: "Claude",
  windows: [
    { id: "five_hour", label: "Session", shortLabel: "5h", usedPct: 31 },
    { id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 80 },
  ],
  balances: [{ id: "extra", label: "Extra usage", shortLabel: "extra", used: 14, limit: 50, unit: "usd" }],
});
const codex = report({ sourceId: "codex", sourceLabel: "Codex", windows: [{ id: "weekly", label: "Weekly", remainingPct: 88 }] });

function preferences(
  pins: UsagePreferences["pins"],
  displayAs: UsagePreferences["displayAs"] = "used",
  extra: Partial<UsagePreferences> = {},
): UsagePreferences {
  return { ...DEFAULT_USAGE_PREFERENCES, displayAs, pins, ...extra };
}

function keys(reports: UsageEntry[], prefs: UsagePreferences): string[] {
  return resolvePinnedUsage(reports, prefs, now).flatMap((source) => source.values.map((value) => value.key));
}

test("chooses the richest layout that fits an account's line, down to the values alone", () => {
  const widths = { labelsWidth: 200, compactWidth: 160, valuesWidth: 120, meterCount: 2 };
  assert.equal(choosePinnedUsageLayout({ ...widths, available: 240 }), "meters");
  assert.equal(choosePinnedUsageLayout({ ...widths, available: 239 }), "labels");
  assert.equal(choosePinnedUsageLayout({ ...widths, available: 160 }), "compact");
  assert.equal(choosePinnedUsageLayout({ ...widths, available: 120 }), "values");
  assert.equal(choosePinnedUsageLayout({ ...widths, available: 119 }), "values");
  assert.equal(choosePinnedUsageLayout({ ...widths, available: null }), null);
});

test("holds one summary line per account, keeping the remembered count until complete", () => {
  assert.equal(usageSummaryRowLines({ shown: 0, reserved: 3, complete: false }), 3);
  assert.equal(usageSummaryRowLines({ shown: 1, reserved: 3, complete: false }), 3);
  assert.equal(usageSummaryRowLines({ shown: 4, reserved: 3, complete: false }), 4);
  assert.equal(usageSummaryRowLines({ shown: 2, reserved: 3, complete: true }), 2);
  assert.equal(usageSummaryRowLines({ shown: 0, reserved: 2, complete: true }), 2);
});

test("extracts compact period shorthands for scoped window labels like Gemini wk", () => {
  assert.equal(compactShortLabel("Gemini wk"), "wk");
  assert.equal(compactShortLabel("Gemini 5h"), "5h");
  assert.equal(compactShortLabel("wk Fable"), "wk");
  assert.equal(compactShortLabel("5h"), "5h");
  assert.equal(compactShortLabel("extra"), "");
});

test("defaults to source-wide pins collected from each account and respects defaultEnabled", () => {
  const work = report({
    sourceId: "claude",
    sourceLabel: "Claude",
    account: "work",
    windows: [
      { id: "empty", label: "Empty" },
      { id: "weekly", label: "Weekly", usedPct: 90 },
    ],
  });
  const copilot = report({
    sourceId: "copilot",
    sourceLabel: "GitHub Copilot",
    defaultEnabled: false,
    windows: [{ id: "premium_interactions", label: "Premium requests", usedPct: 100 }],
  });
  const sources = resolvePinnedUsage([claude, codex, work, copilot], preferences(null), now);
  assert.deepEqual(
    sources.flatMap((source) => source.values.map((value) => [value.key, value.valueText])),
    [
      ["claude:default/five_hour", "31%"],
      ["claude:default/weekly", "80%"],
      ["claude:work/weekly", "90%"],
      ["codex:default/weekly", "12%"],
    ],
  );
  // Explicitly turning Copilot on shows it.
  const withCopilot = setUsageCardOn(preferences(null), "copilot:default", true);
  assert.ok(keys([claude, copilot], withCopilot).includes("copilot:default/premium_interactions"));
});

test("defaults to every window the source marks as summary, when it marks any", () => {
  const marked = report({
    sourceId: "claude",
    sourceLabel: "Claude",
    windows: [
      { id: "five_hour", label: "Session", usedPct: 31, summary: true },
      { id: "weekly", label: "Weekly", usedPct: 80, summary: true },
      { id: "weekly_model_fable", label: "Weekly · Fable", usedPct: 0 },
    ],
  });
  assert.deepEqual(keys([marked], preferences(null)), ["claude:default/five_hour", "claude:default/weekly"]);
});

test("supports pinning balances alongside windows and moving cards", () => {
  const reports = [claude, codex];
  const withBalance = toggleUsagePin({
    preferences: preferences(null),
    pin: { sourceId: "claude", balanceId: "extra" },
    reports,
  });
  const sources = resolvePinnedUsage(reports, withBalance, now);
  assert.deepEqual(
    sources[0].values.map((v) => [v.key, v.valueText, v.meter !== null]),
    [
      ["claude:default/five_hour", "31%", true],
      ["claude:default/balance/extra", "$14/$50", false],
    ],
  );
  const moved = moveUsageCard(withBalance, ["claude:default", "codex:default"], "codex:default", -1);
  assert.deepEqual(
    resolvePinnedUsage(reports, moved, now).map((s) => s.key),
    ["codex:default", "claude:default"],
  );
});

test("orders each line shortest window first and drops scopes the line does not need", () => {
  const antigravity = report({
    sourceId: "antigravity",
    sourceLabel: "Antigravity",
    windows: [
      { id: "gemini-weekly", label: "Gemini · Weekly", shortLabel: "Gemini wk", usedPct: 40, durationSeconds: 604800 },
      { id: "gemini-5h", label: "Gemini · 5h", shortLabel: "Gemini 5h", usedPct: 10, durationSeconds: 18000 },
      { id: "3p-weekly", label: "Claude and GPT · Weekly", shortLabel: "Claude and GPT wk", usedPct: 5, durationSeconds: 604800 },
    ],
  });
  const fable = report({
    sourceId: "claude",
    sourceLabel: "Claude",
    windows: [
      { id: "five_hour", label: "Session", shortLabel: "5h", usedPct: 31 },
      { id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 80 },
      { id: "weekly_model_fable", label: "Weekly · Fable", shortLabel: "wk Fable", usedPct: 3 },
    ],
  });
  const labels = (pins: UsagePreferences["pins"]) =>
    resolvePinnedUsage([fable, antigravity], preferences(pins), now).map((source) => source.values.map((value) => value.shortLabel));
  const gemini = [
    { sourceId: "antigravity", windowId: "gemini-weekly" },
    { sourceId: "antigravity", windowId: "gemini-5h" },
  ];
  const claudePins = [
    { sourceId: "claude", windowId: "weekly" },
    { sourceId: "claude", windowId: "five_hour" },
  ];
  assert.deepEqual(labels([...claudePins, ...gemini]), [
    ["5h", "wk"],
    ["5h", "wk"],
  ]);
  // Two weekly windows on one line keep their scopes apart.
  assert.deepEqual(labels([...gemini, { sourceId: "antigravity", windowId: "3p-weekly" }]), [["5h", "Gemini wk", "Claude and GPT wk"]]);
  // "wk Fable" keeps its scope, since Claude has a window named just "wk".
  assert.deepEqual(labels([{ sourceId: "claude", windowId: "weekly_model_fable" }]), [["wk Fable"]]);
  // A plain window with no short label still counts: "Weekly" is "wk".
  const review = report({
    sourceId: "codex",
    sourceLabel: "Codex",
    windows: [
      { id: "weekly", label: "Weekly", usedPct: 20 },
      { id: "code_review_weekly", label: "Code review · Weekly", shortLabel: "Review wk", usedPct: 5 },
    ],
  });
  const [line] = resolvePinnedUsage([review], preferences([{ sourceId: "codex", windowId: "code_review_weekly" }]), now);
  assert.deepEqual(
    line.values.map((value) => value.shortLabel),
    ["Review wk"],
  );
});

test("formats the share left when the user reads usage as remaining", () => {
  const [value] = resolvePinnedUsage([codex], preferences(null, "remaining"), now)[0].values;
  assert.equal(value.valueText, "88%");
  assert.equal(value.label, "Codex Weekly 88% left");
});

test("parses Paseo 0.20 wire payloads including not_fetched, durationSeconds, and refreshDeferred", () => {
  const parsed = usageEntries.parse([
    {
      id: "antigravity:abc",
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      account: {},
      fetchedAt: "2026-12-09T11:54:36.004Z",
      refresh: "manual",
      report: { status: "not_fetched" },
    },
    {
      id: "claude:def",
      sourceId: "claude",
      sourceLabel: "Claude",
      account: { label: "francois@ridecell.com" },
      fetchedAt: "2026-12-09T11:51:03.797Z",
      successfulAt: "2026-12-09T11:51:04.158Z",
      refreshDeferred: { reason: "rate_limited", retryAt: "2026-12-09T12:10:00.000Z" },
      report: {
        status: "available",
        planLabel: "Team 5x",
        windows: [{ id: "five_hour", label: "Session", shortLabel: "5h", usedPct: 2, durationSeconds: 18000 }],
      },
    },
  ]);
  const notFetched = resolveUsageReport(parsed[0], now);
  assert.equal(notFetched.notice, "Not checked yet. Antigravity usage updates only when you refresh it.");
  assert.deepEqual(notFetched.messages, []);

  const deferred = acknowledgeDeferredRefresh(parsed[1]);
  const deferredResolved = resolveUsageReport(deferred, Date.parse("2026-12-09T12:00:00.000Z"));
  assert.equal(deferredResolved.notice, "Rate limited · retrying in 10m");
});

test("a failed report keeps its last successful windows in the sidebar with hasError", () => {
  const entry: UsageEntry = {
    ...codex,
    report: { status: "error", error: "Rate limited.", retryAt: new Date(now + 10 * 60_000).toISOString() },
    lastSuccessful: {
      fetchedAt: "2026-10-30T11:00:00Z",
      report: { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct: 20 }] },
    },
    loginErrors: [
      { harness: "Codex", report: { status: "unavailable", problem: { kind: "rejected", status: 401, refreshedBy: "codex" } } },
    ],
  };
  const resolved = resolveUsageReport(entry, now);
  assert.equal(resolved.retained, true);
  assert.equal(resolved.forecastAt, null);
  assert.deepEqual(resolved.messages, ["Codex: Login rejected (HTTP 401). Run codex to refresh it."]);
  const pinned = resolvePinnedUsage([entry], preferences(null), now);
  assert.equal(pinned.length, 1);
  assert.equal(pinned[0].hasError, true);
});

test("resolves multi-host choice: picked host, else active host, else first online host", () => {
  const hosts = [
    { serverId: "srv_agents", label: "fc-agents", isConnected: true, isConnecting: false },
    { serverId: "srv_thinkpad", label: "fc-thinkpad", isConnected: true, isConnecting: false },
  ];
  assert.equal(resolveUsageHostId({ pickedServerId: "srv_thinkpad", activeServerId: "srv_agents", hosts }), "srv_thinkpad");
  assert.equal(resolveUsageHostId({ pickedServerId: null, activeServerId: "srv_agents", hosts }), "srv_agents");
  assert.equal(resolveUsageModalHostId({ pickedServerId: "srv_offline", activeServerId: "srv_thinkpad", hosts }), "srv_thinkpad");
  assert.equal(resolveUsageSidebarItem({ hostPending: true, reportsSettled: false, sources: [] }).kind, "loading");
  assert.equal(resolveUsageSidebarItem({ hostPending: false, reportsSettled: true, sources: [] }).kind, "entry");
});

test("applies pushed live usage updates and schedules next poll respecting manual and retryAt", () => {
  const pushed: UsageEntry = { ...claude, fetchedAt: "2026-10-30T11:59:00.000Z" };
  const updated = applyPushedReport([claude], pushed);
  assert.equal(updated?.[0].fetchedAt, "2026-10-30T11:59:00.000Z");

  const manual: UsageEntry = { ...claude, refresh: "manual", report: { status: "error", error: "boom" } };
  const delay = nextUsagePollDelayMs({
    reports: [manual],
    updatedAt: now,
    now,
    intervalMs: 300_000,
    errorIntervalMs: 60_000,
  });
  assert.equal(delay, 300_000);
});

test("auto-refreshes Antigravity safely at most once every 15 minutes", () => {
  const base = {
    sourceId: "antigravity",
    refresh: "manual" as const,
    fetchedAt: new Date(now - 5 * 60_000).toISOString(),
    report: { status: "available" as const, windows: [] },
  };
  assert.equal(shouldAutoRefreshAntigravity(base, now), false);
  assert.equal(shouldAutoRefreshAntigravity({ ...base, fetchedAt: new Date(now - ANTIGRAVITY_REFRESH_TTL_MS).toISOString() }, now), true);
  assert.equal(shouldAutoRefreshAntigravity({ ...base, report: { status: "not_fetched" } }, now), true);
  assert.equal(shouldAutoRefreshAntigravity({ ...base, report: { status: "not_fetched" } }, now, now + 60_000), false);
  assert.equal(shouldAutoRefreshAntigravity({ ...base, defaultEnabled: false, report: { status: "not_fetched" } }, now), false);
  assert.equal(
    shouldAutoRefreshAntigravity(
      {
        ...base,
        fetchedAt: new Date(now - ANTIGRAVITY_REFRESH_TTL_MS).toISOString(),
        report: { status: "error", error: "429", retryAt: new Date(now + 60_000).toISOString() },
      },
      now,
    ),
    false,
  );
  assert.equal(shouldAutoRefreshAntigravity({ ...base, sourceId: "other", report: { status: "not_fetched" } }, now), false);
});

test("blends the surfaces Paseo keeps from plugins out of the ones it shares", () => {
  assert.equal(blend("#272A29", "#A1A5A4", 0.23), "#434645");
  assert.equal(blend("rgb(0, 0, 0)", "#A1A5A4", 0.23), null);
});

test("attributes multi-account provider instances and disambiguates sidebar source tags", () => {
  const personal: UsageEntry = {
    ...claude,
    id: "claude:personal",
    providerInstances: [{ id: "claude", label: "Claude" }],
    account: { label: "home@example.com" },
  };
  const work: UsageEntry = {
    ...claude,
    id: "claude:work",
    providerInstances: [{ id: "claude-work", label: "Claude (Work)" }],
    account: { label: "work@example.com" },
  };
  assert.equal(formatUsageSourceName(personal), "Claude");
  assert.equal(formatUsageSourceName(work), "Claude (Work)");
  assert.equal(formatUsageAccountName(work), "Claude (Work) (work@example.com)");

  const tags = usageSourceTags([personal, work]);
  assert.equal(tags.get("claude:personal"), undefined);
  assert.equal(tags.get("claude:work"), "Work");

  const pinned = resolvePinnedUsage([personal, work], preferences(null), now);
  assert.deepEqual(
    pinned.map((source) => [source.key, source.tag]),
    [
      ["claude:personal", null],
      ["claude:work", "Work"],
    ],
  );
});

test("keeps cached usage reports visible across brief host disconnects", () => {
  const ready = resolveUsageView({
    hostLabel: "fc-vps",
    isConnected: false,
    enabled: true,
    query: { data: [claude], error: null, isFetching: false },
  });
  assert.equal(ready.kind, "ready");

  const offline = resolveUsageView({
    hostLabel: "fc-vps",
    isConnected: false,
    enabled: true,
    query: { data: undefined, error: null, isFetching: false },
  });
  assert.equal(offline.kind, "unavailable");
});
