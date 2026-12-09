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
  it("measures end-to-end model rate (TTFT included), TTFT, and cache hit ratio with cumulative usage", () => {
    const meter = createAgentMeter();
    meter.setModel("gemini-4-neon");
    meter.setThinking("high");
    meter.seedUsage({ inputTokens: 10_000, cachedInputTokens: 50_000, outputTokens: 2_000 });

    meter.turnStarted(1_000, "t1");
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
    assert.equal(row.model, "gemini-4-neon");
    assert.equal(row.thinking, "high");
  });

  it("handles providers that reset usage counters between turns", () => {
    const meter = createAgentMeter();
    meter.seedUsage({ inputTokens: 5_000, outputTokens: 800 });

    meter.turnStarted(0, "t2");
    meter.textChunk(500, "a:1", "Short");
    meter.textChunk(1_500, "a:1", "Short reply generated cleanly.");
    const row = meter.turnEnded(1_500, "completed", { inputTokens: 1_200, outputTokens: 60 });

    assert.ok(row);
    assert.equal(row.outputTokens, 60);
    assert.equal(row.inputTokens, 1_200);
    assert.equal(Math.round(row.tokPerSec ?? 0), 40);
  });

  it("excludes tool execution and permission wait time from model rate", () => {
    const meter = createAgentMeter();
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
    const row = meter.turnEnded(10_000, "completed", { outputTokens: 120 });

    assert.ok(row);
    assert.equal(row.outputTokens, 120);
    assert.equal(row.toolWaitMs, 4_000);
    assert.equal(row.userWaitMs, 3_000);
    assert.equal(row.decodeMs, 2_500);
    assert.equal(row.steps, 2);
    assert.equal(Math.round(row.tokPerSec ?? 0), 40);
  });

  it("reconciles post-turn usage for reasoning models consistently with net model time", () => {
    const meter = createAgentMeter();
    meter.setModel("gemini-4-neon");
    meter.seedUsage({ inputTokens: 95_996, cachedInputTokens: 1_170_619, outputTokens: 12_498 });

    meter.turnStarted(0, "t-acp");
    meter.textChunk(4_273, "r:1", "Short reasoning summary.");
    meter.toolStarted(4_500, "call-1");
    meter.toolEnded(5_813, "call-1");
    meter.textChunk(15_483, "a:1", "First chunk of final reply. ");
    meter.textChunk(16_061, "a:1", "First chunk of final reply. Rest of the short visible reply here.");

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

  it("does not reset TTFT or streamed text when a duplicate turn_started arrives without turnId", () => {
    const meter = createAgentMeter();
    meter.seedUsage(null);

    meter.turnStarted(1_000, "acp:msg_1");
    meter.textChunk(2_000, "a:1", "First words already streaming");
    meter.turnStarted(2_200, null);

    const live = meter.snapshot(2_200);
    assert.equal(live.startedAt, 1_000);
    assert.equal(live.ttftMs, 1_000);
    assert.ok(live.liveTokPerSec !== null && live.liveTokPerSec > 0);
  });

  it("absorbs historical baseline if usage arrives before seeding", () => {
    const meter = createAgentMeter();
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
      "TTFT 1.4s · ≈62.4 tok/s",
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
      "TTFT 1.4s · 0.0 tok/s",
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
      "TTFT 1.4s · tool",
    );
  });
});
