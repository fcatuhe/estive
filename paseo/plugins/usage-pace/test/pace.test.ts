import assert from "node:assert/strict";
import { test } from "node:test";
import { formatResetLabel, formatRunsOutIn } from "../client/format.ts";
import { outlookLabel, paceLabel, paceLine, paceTone, windowDurationMs, windowPace } from "../client/pace.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.parse("2026-10-30T12:00:00Z");

function weekly(usedPct: number, untilReset: number, id = "weekly", durationSeconds?: number) {
  return { id, label: "Weekly", usedPct, resetsAt: new Date(now + untilReset).toISOString(), durationSeconds };
}

test("under the elapsed share is in reserve and lasts until reset", () => {
  const pace = windowPace(weekly(40, 3.5 * DAY), now);
  assert.ok(pace);
  assert.equal(pace.stage, "reserve");
  assert.equal(paceLine(pace), "Pace: 10% in reserve · Lasts until reset");
});

test("over the elapsed share is in deficit and runs out before reset", () => {
  const pace = windowPace(weekly(60, 3.5 * DAY), now);
  assert.ok(pace);
  assert.equal(paceLabel(pace), "10% in deficit");
  // 60% in 3.5 days leaves 40% for 3.5 * 40 / 60 = 2.33 days.
  assert.equal(outlookLabel(pace), "Runs out in 2d 8h");
});

test("within two points is on pace", () => {
  const pace = windowPace(weekly(51.5, 3.5 * DAY), now);
  assert.equal(pace?.stage, "on_pace");
  assert.equal(paceLabel(pace!), "On pace");
});

test("tones the bar green up to 2 points over pace, yellow up to 12, red beyond", () => {
  // Half the week has elapsed, so the elapsed share is 50%.
  const tone = (used: number) => paceTone(windowPace(weekly(used, 3.5 * DAY), now)!);
  assert.equal(tone(20), "success");
  assert.equal(tone(52), "success");
  assert.equal(tone(53), "warning");
  assert.equal(tone(62), "warning");
  assert.equal(tone(63), "danger");
  assert.equal(tone(95), "danger");
});

test("hides the pace early in the window, once exhausted, and for unknown windows", () => {
  assert.equal(windowPace({ ...weekly(1, 4.9 * HOUR), id: "five_hour" }, now), null);
  assert.equal(windowPace(weekly(100, 2 * DAY), now), null);
  assert.equal(windowPace(weekly(30, 2 * DAY, "rolling"), now), null);
  assert.equal(windowPace(weekly(30, 8 * DAY), now), null);
  assert.equal(windowPace(weekly(40, 3.5 * DAY), now, null), null);
});

test("prefers durationSeconds over id heuristics, and handles Gemini and Claude window ids", () => {
  const reset = Date.parse("2026-11-01T00:00:00Z");
  assert.equal(windowDurationMs({ id: "rolling", durationSeconds: 18_000 }, reset), 5 * HOUR);
  assert.equal(windowDurationMs({ id: "gemini-5h", durationSeconds: 18_000 }, reset), 5 * HOUR);
  assert.equal(windowDurationMs({ id: "gemini-weekly", durationSeconds: 604_800 }, reset), 7 * DAY);
  assert.equal(windowDurationMs("gemini-5h", reset), 5 * HOUR);
  assert.equal(windowDurationMs("gemini-weekly", reset), 7 * DAY);
  assert.equal(windowDurationMs("3p-5h", reset), 5 * HOUR);
  assert.equal(windowDurationMs("3p-weekly", reset), 7 * DAY);
  assert.equal(windowDurationMs("five_hour", reset), 5 * HOUR);
  assert.equal(windowDurationMs("five-hour", reset), 5 * HOUR);
  assert.equal(windowDurationMs("code_review:weekly", reset), 7 * DAY);
  assert.equal(windowDurationMs("weekly_model_fable", reset), 7 * DAY);
  assert.equal(windowDurationMs("extra_usage_monthly", reset), 31 * DAY);
  assert.equal(windowDurationMs("gpt-5:86400s", reset), DAY);
  assert.equal(windowDurationMs("monthly", reset), 31 * DAY);
});

test("computes pace for Antigravity Gemini 5h and Claude weekly windows", () => {
  // Gemini 5h: 34% used 1h into a 5h window (20% elapsed) -> 14% deficit, danger
  const gemini = windowPace(
    { id: "gemini-5h", label: "Gemini · 5h", usedPct: 34, resetsAt: new Date(now + 4 * HOUR).toISOString(), durationSeconds: 18_000 },
    now,
  );
  assert.ok(gemini);
  assert.equal(paceLabel(gemini), "14% in deficit");
  assert.equal(paceTone(gemini), "danger");

  // Claude weekly: 91% used with 34h left of 168h (~79.8% elapsed) -> 11% deficit, warning
  const claude = windowPace(
    { id: "weekly", label: "Weekly", usedPct: 91, resetsAt: new Date(now + 34 * HOUR).toISOString(), durationSeconds: 604_800 },
    now,
  );
  assert.ok(claude);
  assert.equal(paceLabel(claude), "11% in deficit");
  assert.equal(paceTone(claude), "warning");
});

test("evaluates pace at sampledAt so manual snapshots do not drift into false reserve", () => {
  // Reading was taken 2h ago when 1h of a 5h window had elapsed (20% elapsed, 50% used -> 30% deficit).
  // Projected run-out was 1h after the reading (1h before now) -> May have run out.
  const sampledAt = new Date(now - 2 * HOUR).toISOString();
  const resetsAt = new Date(now + 2 * HOUR).toISOString();
  const pace = windowPace({ id: "gemini-5h", label: "Gemini · 5h", usedPct: 50, resetsAt, durationSeconds: 18_000 }, now, sampledAt);
  assert.ok(pace);
  assert.equal(pace.stage, "deficit");
  assert.equal(Math.round(pace.expectedPct), 20);
  assert.equal(pace.mayHaveRunOut, true);
  assert.equal(outlookLabel(pace), "May have run out");
});

test("counts down in two units at most, dropping a unit that is zero, like Paseo", () => {
  const at = (ms: number) => new Date(now + ms).toISOString();
  assert.equal(formatResetLabel(at(43 * 60_000), false, now), "resets in 43m");
  assert.equal(formatResetLabel(at(2 * HOUR), false, now), "resets in 2h");
  assert.equal(formatResetLabel(at(HOUR + 12 * 60_000), false, now), "resets in 1h 12m");
  assert.equal(formatResetLabel(at(DAY), false, now), "resets in 24h");
  assert.equal(formatResetLabel(at(4 * DAY + 23 * HOUR + 59 * 60_000), false, now), "resets in 4d 23h");
  assert.equal(formatResetLabel(at(-1), true, now), "Reset time passed");
  assert.equal(formatRunsOutIn(30_000), "runs out in 0m");
  assert.equal(formatRunsOutIn(0), "runs out now");
});
