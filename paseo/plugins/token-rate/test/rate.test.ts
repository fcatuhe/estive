import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAgentMeter } from "../server/meter.ts";
import {
  formatDuration,
  formatLiveStatus,
  formatPercent,
  formatRate,
  formatTimelineDetails,
  formatTimelineSummary,
  formatTokens,
} from "../shared/format.ts";

describe("token-rate meter", () => {
  it("measures end-to-end model rate, TTFT, and cache hit ratio with session totals (pi)", () => {
    const meter = createAgentMeter();
    meter.setProvider("pi");
    meter.setModel("gpt-6.2-sol");
    meter.setThinking("high");
    meter.seedUsage({ inputTokens: 10_000, cachedInputTokens: 50_000, outputTokens: 2_000 });

    assert.equal(meter.turnStarted(1_000, "t1"), true);
    assert.equal(meter.snapshot(1_500).startedAt, 1_000);
    assert.equal(meter.hasFirstToken(), false);

    meter.textChunk(2_000, "a:1", "Hello ");
    meter.textChunk(3_000, "a:1", "Hello world, this is a streamed response with enough characters.");
    meter.textChunk(4_000, "a:1", "Hello world, this is a streamed response with enough characters. Even more text here.");

    const live = meter.snapshot(4_000);
    assert.equal(live.ttftMs, 1_000);
    assert.equal(meter.hasFirstToken(), true);
    assert.equal(Math.round(live.liveTokPerSec ?? 0), Math.round(live.tokPerSec ?? 0));
    assert.equal(meter.snapshot(5_200).liveTokPerSec, 0);

    const row = meter.turnEnded(4_000, "completed", {
      inputTokens: 11_000,
      cachedInputTokens: 59_000,
      outputTokens: 2_120,
    });

    assert.ok(row);
    assert.equal(row.estimated, false);
    assert.equal(row.outputTokens, 120);
    assert.equal(row.ttftMs, 1_000);
    assert.equal(row.decodeMs, 2_000);
    assert.equal(row.durationMs, 3_000);
    assert.equal(Math.round(row.tokPerSec ?? 0), 40);
    assert.equal(row.inputTokens, 10_000);
    assert.equal(row.cachedTokens, 9_000);
    assert.equal(row.cacheHitRatio, 0.9);
    assert.equal(row.steps, 1);
    assert.equal(row.model, "gpt-6.2-sol");
    assert.equal(row.thinking, "high");
  });

  it("sums each call's usage for codex and opencode, which report the latest call alone", () => {
    for (const provider of ["opencode", "codex"]) {
      const meter = createAgentMeter();
      meter.setProvider(provider);
      meter.seedUsage({ inputTokens: 900, cachedInputTokens: 60_000, outputTokens: 100 });

      meter.turnStarted(0, "t-calls");
      meter.textChunk(1_000, "a:1", "Reading the files now.");
      meter.usageUpdated(2_000, { inputTokens: 1_000, cachedInputTokens: 20_000, outputTokens: 200 });
      meter.usageUpdated(2_000, { inputTokens: 1_000, cachedInputTokens: 20_000, outputTokens: 200 });
      meter.usageUpdated(4_000, { inputTokens: 500, cachedInputTokens: 21_000, outputTokens: 300 });
      const row = meter.turnEnded(6_000, "completed", { inputTokens: 500, cachedInputTokens: 22_000, outputTokens: 400 });

      assert.ok(row, provider);
      assert.equal(row.outputTokens, 900, provider);
      assert.equal(row.cachedTokens, 63_000, provider);
      if (provider === "opencode") {
        assert.equal(row.inputTokens, 2_000 + 63_000);
      }
      assert.equal(row.steps, 3, provider);
      assert.equal(row.estimated, false, provider);
    }
  });

  it("reads codex input as already holding its cached tokens", () => {
    const meter = createAgentMeter();
    meter.setProvider("codex");
    meter.seedUsage(null);
    meter.turnStarted(0, "t-codex-cache");
    meter.textChunk(1_000, "a:1", "Looking at the repository layout.");
    const row = meter.turnEnded(4_000, "completed", { inputTokens: 80_000, cachedInputTokens: 72_000, outputTokens: 300 });
    assert.ok(row);
    assert.equal(row.inputTokens, 80_000);
    assert.equal(row.cachedTokens, 72_000);
    assert.equal(row.cacheHitRatio, 0.9);
  });

  it("tells opencode's 2.x session totals from 1.x per-step numbers by the step's context", () => {
    const meter = createAgentMeter();
    meter.setProvider("opencode");
    meter.seedUsage({ inputTokens: 400_000, cachedInputTokens: 2_000_000, outputTokens: 30_000 });

    meter.turnStarted(0, "t-oc2");
    meter.textChunk(1_000, "a:1", "Looking into the failing test.");
    meter.usageUpdated(2_000, {
      inputTokens: 402_000,
      cachedInputTokens: 2_040_000,
      outputTokens: 30_200,
      contextWindowUsedTokens: 45_000,
    });
    meter.usageUpdated(4_000, {
      inputTokens: 403_000,
      cachedInputTokens: 2_085_000,
      outputTokens: 30_500,
      contextWindowUsedTokens: 47_000,
    });
    const row = meter.turnEnded(5_000, "completed");
    assert.ok(row);
    assert.equal(row.outputTokens, 500);
    assert.equal(row.cachedTokens, 85_000);
    assert.equal(row.inputTokens, 3_000 + 85_000);
  });

  it("does not count a restored pi session's history when its baseline is unknown", () => {
    const meter = createAgentMeter();
    meter.setProvider("pi");
    meter.turnStarted(0, "t-restored");
    meter.textChunk(1_000, "a:1", "Picking up where we left off.");
    meter.usageUpdated(3_000, { inputTokens: 900_000, cachedInputTokens: 600_000, outputTokens: 40_000 });
    const row = meter.turnEnded(6_000, "completed", { inputTokens: 905_000, cachedInputTokens: 630_000, outputTokens: 40_250 });
    assert.ok(row);
    assert.equal(row.outputTokens, 250);
  });

  it("keeps the stream's base provider over a profile id from hooks", () => {
    const meter = createAgentMeter();
    meter.setProvider("codex", true);
    meter.setProvider("codex-work-profile");
    meter.seedUsage(null);
    meter.turnStarted(0, "t-profile");
    meter.textChunk(1_000, "a:1", "Checking the profile setup.");
    const row = meter.turnEnded(3_000, "completed", { inputTokens: 50_000, cachedInputTokens: 45_000, outputTokens: 100 });
    assert.ok(row);
    assert.equal(row.inputTokens, 50_000);
  });

  it("counts only this turn's share of pi session totals, turn after turn", () => {
    const meter = createAgentMeter();
    meter.setProvider("pi");
    meter.seedUsage({ inputTokens: 1_000_000, cachedInputTokens: 700_000, outputTokens: 50_000 });

    meter.turnStarted(0, "t-a");
    meter.textChunk(1_000, "a:1", "First answer streamed here.");
    meter.usageUpdated(3_000, { inputTokens: 1_010_000, cachedInputTokens: 740_000, outputTokens: 50_300 });
    const first = meter.turnEnded(4_000, "completed");
    assert.ok(first);
    assert.equal(first.outputTokens, 300);
    assert.equal(first.inputTokens, 50_000);

    meter.turnStarted(10_000, "t-b");
    meter.textChunk(11_000, "a:1", "Second answer streamed here.");
    const second = meter.turnEnded(13_000, "completed", { inputTokens: 1_020_000, cachedInputTokens: 780_000, outputTokens: 50_500 });
    assert.ok(second);
    assert.equal(second.outputTokens, 200);
    assert.ok(second.tokPerSec !== null);
  });

  it("keeps a turn's only usage when no baseline was seeded (Claude reports once, at the end)", () => {
    const meter = createAgentMeter();
    meter.setProvider("claude");
    meter.turnStarted(0, "t-unseeded");
    meter.textChunk(1_000, "a:1", "An answer without a seeded baseline.");
    const row = meter.turnEnded(5_000, "completed", { inputTokens: 10, cachedInputTokens: 30_000, outputTokens: 400 });
    assert.ok(row);
    assert.equal(row.estimated, false);
    assert.equal(row.outputTokens, 400);
  });

  it("accumulates incremental delta chunks even when later chunks are shorter than earlier ones", () => {
    const meter = createAgentMeter();
    meter.setProvider("antigravity");
    meter.seedUsage(null);

    meter.turnStarted(0, "t-delta");
    meter.textChunk(1_000, "a:1", "First long chunk of text ");
    meter.textChunk(1_400, "a:1", "and ");
    meter.textChunk(1_800, "a:1", "short ");
    meter.textChunk(2_200, "a:1", "ones!");

    const live = meter.snapshot(2_500);
    assert.equal(live.ttftMs, 1_000);
    assert.ok(live.liveTokPerSec !== null && live.liveTokPerSec > 0);
    assert.equal(live.outputTokens, Math.round(("First long chunk of text " + "and " + "short " + "ones!").length / 3.6));
  });

  it("uses per-turn usage directly on antigravity without subtracting the previous turn", () => {
    const meter = createAgentMeter();
    meter.setProvider("antigravity");
    meter.setModel("gemini-4-neon");
    meter.seedUsage({ inputTokens: 4_000, cachedInputTokens: 793_530, outputTokens: 258 });

    meter.turnStarted(0, "t-per-turn");
    meter.usageUpdated(500, { inputTokens: 4_000, cachedInputTokens: 793_530, outputTokens: 258 });
    meter.textChunk(1_000, "a:1", "Hello ");
    meter.textChunk(2_000, "a:1", "world!");

    const row = meter.turnEnded(4_000, "completed", {
      inputTokens: 4_587,
      cachedInputTokens: 804_230,
      outputTokens: 266,
    });

    assert.ok(row);
    assert.equal(row.estimated, false);
    assert.equal(row.outputTokens, 266);
    assert.equal(row.inputTokens, 4_587 + 804_230);
    assert.equal(row.cachedTokens, 804_230);
    assert.equal(Math.round(row.tokPerSec ?? 0), 67);
  });

  it("freezes TTFT on a tool-first turn and keeps tok/s visible after the tool ends", () => {
    const meter = createAgentMeter();
    meter.setProvider("antigravity");
    meter.seedUsage(null);

    meter.turnStarted(0, "t-tool-first");
    meter.toolStarted(2_000, "call-1");
    assert.equal(meter.hasFirstToken(), true);
    assert.equal(meter.snapshot(3_000).ttftMs, 2_000);
    assert.equal(formatLiveStatus(meter.snapshot(3_000), 3_000), "TTFT 2.0s · 0.0 tok/s · tool 1.0s");

    meter.toolEnded(4_000, "call-1");
    const afterTool = meter.snapshot(6_000);
    assert.equal(afterTool.ttftMs, 2_000);
    assert.equal(formatLiveStatus(afterTool, 6_000), "TTFT 2.0s · 0.0 tok/s · tool 2.0s");

    meter.textChunk(9_000, "a:1", "Finished checking the system.");
    const row = meter.turnEnded(10_000, "completed", { outputTokens: 200 });
    assert.ok(row);
    assert.equal(row.ttftMs, 2_000);
    assert.equal(row.toolWaitMs, 2_000);
    assert.equal(row.decodeMs, 6_000);
    assert.equal(row.ttftMs! + row.decodeMs + row.toolWaitMs, row.durationMs);
    assert.equal(Math.round(row.tokPerSec ?? 0), 25);
  });

  it("does not corrupt live rate when a fast tool finishes shortly after text", () => {
    const meter = createAgentMeter();
    meter.setProvider("antigravity");
    meter.seedUsage(null);

    meter.turnStarted(0, "t-fast-tool");
    meter.textChunk(800, "a:1", "Running a quick command now");
    meter.toolStarted(800, "call-1");
    meter.toolEnded(1_550, "call-1");

    const live = meter.snapshot(1_550);
    assert.ok(live.liveTokPerSec !== null && live.liveTokPerSec > 5 && live.liveTokPerSec < 20);
  });

  it("excludes tool execution and permission wait time from model rate", () => {
    const meter = createAgentMeter();
    meter.setProvider("codex");
    meter.seedUsage(null);

    meter.turnStarted(0, "t3");
    meter.textChunk(500, "a:1", "Checking files");
    meter.textChunk(1_500, "a:1", "Checking files before running shell command.");
    meter.usageUpdated(1_500, { outputTokens: 50 });

    meter.toolStarted(1_500, "call-1");
    assert.equal(meter.snapshot(3_000).tooling, true);
    assert.equal(meter.snapshot(3_000).liveTokPerSec, null);
    meter.toolEnded(5_500, "call-1");

    meter.permissionStarted(5_500, "perm-1");
    assert.equal(meter.snapshot(6_500).waiting, true);
    meter.permissionEnded(8_500, "perm-1");

    meter.textChunk(9_000, "a:2", "Done");
    meter.textChunk(10_000, "a:2", "Done applying the change cleanly.");
    const row = meter.turnEnded(10_000, "completed", { outputTokens: 70 });

    assert.ok(row);
    assert.equal(row.outputTokens, 120);
    assert.equal(row.toolWaitMs, 4_000);
    assert.equal(row.userWaitMs, 3_000);
    assert.equal(row.decodeMs, 2_500);
    assert.equal(row.steps, 2);
    assert.equal(Math.round(row.tokPerSec ?? 0), 40);
  });

  it("takes a tool waiting on a permission prompt out of model time once", () => {
    const meter = createAgentMeter();
    meter.setProvider("claude");
    meter.seedUsage(null);

    meter.turnStarted(0, "t-perm");
    meter.textChunk(1_000, "a:1", "Let me edit that file.");
    meter.toolStarted(2_000, "call-1");
    meter.permissionStarted(2_100, "perm-1");
    const asking = meter.snapshot(20_000);
    assert.equal(asking.waiting, true);
    assert.equal(formatLiveStatus(asking, 20_000), "TTFT 1.0s · 0.0 tok/s · tool 18.0s");
    meter.permissionEnded(32_000, "perm-1");
    meter.toolEnded(33_000, "call-1");
    meter.textChunk(35_000, "a:2", "Done editing the file as requested.");

    const row = meter.turnEnded(36_000, "completed", { outputTokens: 700 });
    assert.ok(row);
    assert.equal(row.toolWaitMs, 31_000);
    assert.equal(row.userWaitMs, 0);
    assert.equal(row.ttftMs! + row.decodeMs + row.toolWaitMs + row.userWaitMs, row.durationMs);
    assert.equal(Math.round(row.tokPerSec ?? 0), 140);
    assert.ok(!formatTimelineDetails(row).includes("wait"));
  });

  it("reconciles post-turn usage for reasoning models consistently with net model time", () => {
    const meter = createAgentMeter();
    meter.setProvider("antigravity");
    meter.setModel("gemini-4-neon");
    meter.seedUsage({ inputTokens: 95_996, cachedInputTokens: 1_170_619, outputTokens: 12_498 });

    meter.turnStarted(0, "t-acp");
    meter.textChunk(4_273, "r:1", "Short reasoning summary.");
    meter.toolStarted(4_500, "call-1");
    meter.toolEnded(5_813, "call-1");
    meter.textChunk(15_483, "a:1", "First chunk of final reply. ");
    meter.textChunk(16_061, "a:1", "Rest of the short visible reply here.");

    const initial = meter.turnEnded(16_061, "completed");
    assert.ok(initial);
    assert.equal(initial.estimated, true);

    const reconciled = meter.reconcileUsage({
      inputTokens: 5_718,
      cachedInputTokens: 470_982,
      outputTokens: 517,
    });
    assert.ok(reconciled);
    assert.equal(reconciled.estimated, false);
    assert.equal(reconciled.outputTokens, 517);
    assert.equal(reconciled.inputTokens, 476_700);
    assert.equal(reconciled.cachedTokens, 470_982);
    assert.ok(reconciled.cacheHitRatio !== null && reconciled.cacheHitRatio > 0.98);
    assert.equal(Math.round(reconciled.tokPerSec ?? 0), 35);
    assert.equal(reconciled.ttftMs! + reconciled.decodeMs + reconciled.toolWaitMs, reconciled.durationMs);
  });

  it("estimates output tokens from streamed characters when usage is absent and calibrates per model", () => {
    const calibration = new Map<string, number>();
    const meter = createAgentMeter(calibration);
    meter.setModel("local-model");
    meter.seedUsage(null);

    meter.turnStarted(0, "t4");
    meter.textChunk(200, "a:1", "a".repeat(180));
    meter.textChunk(1_200, "a:1", "a".repeat(360));
    const estRow = meter.turnEnded(1_200, "completed");

    assert.ok(estRow);
    assert.equal(estRow.estimated, true);
    assert.equal(estRow.outputTokens, 100);
    assert.equal(Math.round(estRow.tokPerSec ?? 0), 83);

    meter.turnStarted(2_000, "t5");
    meter.textChunk(2_200, "a:1", "b".repeat(200));
    meter.textChunk(3_200, "a:1", "b".repeat(400));
    meter.turnEnded(3_200, "completed", { outputTokens: 80 });

    assert.equal(calibration.get("local-model"), 5);
  });

  it("returns no timeline row for canceled or failed turns", () => {
    const meter = createAgentMeter();
    meter.seedUsage(null);

    meter.turnStarted(0, "t6");
    meter.textChunk(200, "a:1", "Partial output");
    const row = meter.turnEnded(1_000, "canceled");

    assert.equal(row, null);
    assert.equal(meter.snapshot(1_000).phase, "canceled");
  });

  it("ignores duplicate turn_started events mid-turn even with a different turnId", () => {
    const meter = createAgentMeter();
    meter.seedUsage(null);

    assert.equal(meter.turnStarted(1_000, "acp:msg_1"), true);
    meter.textChunk(2_000, "a:1", "First words already streaming");
    assert.equal(meter.turnStarted(2_200, null), false);
    assert.equal(meter.turnStarted(2_400, "provider:step_2"), false);

    const live = meter.snapshot(2_400);
    assert.equal(live.startedAt, 1_000);
    assert.equal(live.ttftMs, 1_000);
    assert.ok(live.liveTokPerSec !== null && live.liveTokPerSec > 0);
  });

  it("absorbs the session baseline for session totals if usage arrives before seeding", () => {
    const meter = createAgentMeter();
    meter.setProvider("omp");
    meter.turnStarted(0, "t7");
    meter.textChunk(500, "a:1", "Hello");
    meter.usageUpdated(1_000, { outputTokens: 9_000 });
    meter.textChunk(2_000, "a:1", "Hello there, friend.");
    const row = meter.turnEnded(2_000, "completed", { outputTokens: 9_040 });

    assert.ok(row);
    assert.equal(row.outputTokens, 40);
  });
});

describe("token-rate formatting", () => {
  it("formats rates, durations, tokens, and percentages compactly", () => {
    assert.equal(formatRate(42.34), "42.3 tok/s");
    assert.equal(formatRate(124.7), "125 tok/s");
    assert.equal(formatRate(38.2, true), "≈38.2 tok/s");

    assert.equal(formatDuration(0), "0.0s");
    assert.equal(formatDuration(420), "0.4s");
    assert.equal(formatDuration(1_460), "1.5s");
    assert.equal(formatDuration(72_000), "1m 12s");

    assert.equal(formatTokens(642), "642");
    assert.equal(formatTokens(1_460), "1.5k");
    assert.equal(formatTokens(124_000), "124k");
    assert.equal(formatTokens(1_250_000), "1.25M");
    assert.equal(formatPercent(0.843), "84%");
  });

  it("formats TTFT before speed for live status and chronological details on hover", () => {
    const row = {
      tokPerSec: 58.4,
      ttftMs: 1_400,
      decodeMs: 11_000,
      toolWaitMs: 1_300,
      userWaitMs: 0,
      durationMs: 13_700,
      outputTokens: 642,
      inputTokens: 10_000,
      cachedTokens: 8_400,
      cacheHitRatio: 0.84,
      steps: 2,
      estimated: false,
      model: "gemini-4-neon",
      thinking: "high",
    };

    assert.equal(formatTimelineSummary(row), "TTFT 1.4s · 58.4 tok/s · 642 out · 84% cached");
    assert.equal(
      formatTimelineDetails(row),
      "in 10.0k · TTFT 1.4s · decode 11.0s · tool 1.3s · total 13.7s · 2 calls · gemini-4-neon (high)",
    );
    assert.equal(
      formatTimelineDetails({ ...row, thinking: null }),
      "in 10.0k · TTFT 1.4s · decode 11.0s · tool 1.3s · total 13.7s · 2 calls · gemini-4-neon",
    );
    assert.equal(formatTimelineSummary({ ...row, estimated: true }), "TTFT 1.4s · ≈58.4 tok/s · ≈642 out · 84% cached");

    assert.equal(
      formatLiveStatus({
        ...row,
        turnId: "t1",
        phase: "idle",
        startedAt: null,
        liveTokPerSec: null,
        tooling: false,
        waiting: false,
      }),
      null,
    );

    assert.equal(
      formatLiveStatus(
        {
          ...row,
          ttftMs: null,
          tokPerSec: null,
          toolWaitMs: 0,
          steps: 0,
          outputTokens: 0,
          turnId: "t1",
          phase: "running",
          startedAt: 1_000,
          liveTokPerSec: null,
          tooling: false,
          waiting: false,
        },
        2_300,
      ),
      "TTFT 1.3s",
    );

    assert.equal(
      formatLiveStatus({
        ...row,
        estimated: true,
        turnId: "t1",
        phase: "running",
        startedAt: 1_000,
        liveTokPerSec: 62.4,
        tooling: false,
        waiting: false,
      }),
      "TTFT 1.4s · ≈62.4 tok/s · tool 1.3s",
    );

    assert.equal(
      formatLiveStatus({
        ...row,
        estimated: true,
        turnId: "t1",
        phase: "running",
        startedAt: 1_000,
        liveTokPerSec: 0,
        tooling: false,
        waiting: false,
      }),
      "TTFT 1.4s · 0.0 tok/s · tool 1.3s",
    );

    assert.equal(
      formatLiveStatus({
        ...row,
        estimated: true,
        turnId: "t1",
        phase: "running",
        startedAt: 1_000,
        liveTokPerSec: null,
        tooling: false,
        waiting: false,
      }),
      "TTFT 1.4s · 0.0 tok/s · tool 1.3s",
    );

    assert.equal(
      formatLiveStatus({
        ...row,
        turnId: "t1",
        phase: "running",
        startedAt: 1_000,
        liveTokPerSec: null,
        tooling: true,
        waiting: false,
      }),
      "TTFT 1.4s · 0.0 tok/s · tool 1.3s",
    );

    assert.equal(
      formatLiveStatus({
        ...row,
        turnId: "t1",
        phase: "running",
        startedAt: 1_000,
        liveTokPerSec: null,
        tooling: false,
        waiting: true,
      }),
      "TTFT 1.4s · 0.0 tok/s · tool 1.3s",
    );
  });
});
