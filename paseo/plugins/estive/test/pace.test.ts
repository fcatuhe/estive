import assert from "node:assert/strict";
import { test } from "node:test";
import { formatResetLabel, formatRunsOutIn } from "../client/usage-pace/format.ts";
import { outlookLabel, paceLabel, paceLine, paceTickLayout, paceTone, windowDurationMs, windowPace } from "../client/usage-pace/pace.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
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
  assert.equal(tone(0), "success");
  assert.equal(tone(20), "success");
  assert.equal(tone(52), "success");
  assert.equal(tone(53), "warning");
  assert.equal(tone(62), "warning");
  assert.equal(tone(63), "danger");
  assert.equal(tone(95), "danger");
  assert.equal(tone(100), "danger");
});

test("keeps the pace indicator visible at 0% used across early, mid, and late window", () => {
  const early = windowPace({ ...weekly(0, 5 * HOUR - 30_000), id: "five_hour" }, now);
  assert.ok(early);
  assert.equal(early.stage, "on_pace");
  assert.equal(early.canProject, false);
  assert.equal(paceTone(early), "success");
  assert.equal(paceLine(early), "Pace: On pace");

  const mid = windowPace(weekly(0, 3.5 * DAY), now);
  assert.ok(mid);
  assert.equal(mid.stage, "reserve");
  assert.equal(paceTone(mid), "success");
  assert.equal(paceLine(mid), "Pace: 50% in reserve · Lasts until reset");

  const late = windowPace({ ...weekly(0, 1000), id: "five_hour" }, now);
  assert.ok(late);
  assert.ok(late.expectedPct > 99.9);
  assert.equal(paceTone(late), "success");
  assert.equal(paceLine(late), "Pace: 100% in reserve · Lasts until reset");
});

test("keeps the pace indicator visible early in the window (< 3% elapsed) and tolerates small clock skew", () => {
  // 1 minute into a 5h window (0.33% elapsed): tick + tone visible, no noisy run-out guess yet.
  const veryEarly5h = windowPace({ ...weekly(5, 5 * HOUR - MINUTE), id: "five_hour" }, now);
  assert.ok(veryEarly5h);
  assert.equal(veryEarly5h.canProject, false);
  assert.equal(paceTone(veryEarly5h), "warning");
  assert.equal(paceLine(veryEarly5h), "Pace: 5% in deficit");

  // 4.5 hours into a 7-day Gemini weekly window (2.68% elapsed, >= 1h sample): tick + projection shown.
  const earlyWeekly = windowPace(
    {
      id: "gemini-weekly",
      label: "Gemini · Weekly",
      usedPct: 6.14,
      resetsAt: new Date(now + 7 * DAY - 4.5 * HOUR).toISOString(),
      durationSeconds: 604_800,
    },
    now,
  );
  assert.ok(earlyWeekly);
  assert.equal(earlyWeekly.canProject, true);
  assert.equal(paceTone(earlyWeekly), "warning");
  assert.equal(paceLabel(earlyWeekly), "3% in deficit");
  assert.ok(outlookLabel(earlyWeekly)?.startsWith("Runs out in "));

  // Small server rounding / clock skew right at window start (untilReset = 5h + 30s).
  const skewedStart = windowPace({ ...weekly(0, 5 * HOUR + 30_000), id: "five_hour" }, now);
  assert.ok(skewedStart);
  assert.equal(skewedStart.expectedPct, 0);
  assert.equal(paceTone(skewedStart), "success");
  assert.equal(paceLine(skewedStart), "Pace: On pace");
});

test("keeps the pace indicator visible at very high usage (99%), 100% exhausted, and >100% overage", () => {
  // 99% used mid-window: deficit, danger, still projects run-out.
  const highMid = windowPace(weekly(99, 3.5 * DAY), now);
  assert.ok(highMid);
  assert.equal(highMid.exhausted, false);
  assert.equal(paceTone(highMid), "danger");
  assert.equal(paceLabel(highMid), "49% in deficit");
  assert.ok(outlookLabel(highMid)?.startsWith("Runs out in "));

  // 99% used near the very end (98% elapsed): on pace, still visible.
  const highEnd = windowPace({ ...weekly(99, 6 * MINUTE), id: "five_hour" }, now);
  assert.ok(highEnd);
  assert.equal(highEnd.stage, "on_pace");
  assert.equal(paceTone(highEnd), "success");
  assert.equal(paceLabel(highEnd), "On pace");

  // 100% exhausted mid-window (40% elapsed): tick stays at 40%, red bar, Limit reached.
  const exhaustedMid = windowPace({ ...weekly(100, 3 * HOUR), id: "five_hour" }, now);
  assert.ok(exhaustedMid);
  assert.equal(exhaustedMid.exhausted, true);
  assert.equal(Math.round(exhaustedMid.expectedPct), 40);
  assert.equal(paceTone(exhaustedMid), "danger");
  assert.equal(paceLine(exhaustedMid), "Pace: 60% in deficit · Limit reached");

  // 100% exhausted right at the end (99% elapsed): still danger because limit is reached!
  const exhaustedEnd = windowPace({ ...weekly(100, 3 * MINUTE), id: "five_hour" }, now);
  assert.ok(exhaustedEnd);
  assert.equal(exhaustedEnd.exhausted, true);
  assert.equal(paceTone(exhaustedEnd), "danger");
  assert.equal(paceLine(exhaustedEnd), "Pace: On pace · Limit reached");

  // 100% exhausted at the very start (0% elapsed).
  const exhaustedStart = windowPace({ ...weekly(100, 5 * HOUR), id: "five_hour" }, now);
  assert.ok(exhaustedStart);
  assert.equal(exhaustedStart.expectedPct, 0);
  assert.equal(paceTone(exhaustedStart), "danger");
  assert.equal(paceLine(exhaustedStart), "Pace: 100% in deficit · Limit reached");

  // >100% overage clamps cleanly to 100% exhausted.
  const overage = windowPace(weekly(112, 3.5 * DAY), now);
  assert.ok(overage);
  assert.equal(overage.exhausted, true);
  assert.equal(paceTone(overage), "danger");
  assert.equal(paceLine(overage), "Pace: 50% in deficit · Limit reached");
});

test("works when a source supplies only remainingPct (including 0% and 100% remaining)", () => {
  const full = windowPace(
    { id: "weekly", label: "Weekly", remainingPct: 0, resetsAt: new Date(now + 3.5 * DAY).toISOString(), durationSeconds: 604_800 },
    now,
  );
  assert.ok(full);
  assert.equal(full.exhausted, true);
  assert.equal(paceTone(full), "danger");
  assert.equal(paceLine(full), "Pace: 50% in deficit · Limit reached");

  const empty = windowPace(
    { id: "weekly", label: "Weekly", remainingPct: 100, resetsAt: new Date(now + 3.5 * DAY).toISOString(), durationSeconds: 604_800 },
    now,
  );
  assert.ok(empty);
  assert.equal(empty.stage, "reserve");
  assert.equal(paceLine(empty), "Pace: 50% in reserve · Lasts until reset");
});

test("anchors the 2px tick inside [0%, 100%] in both used and remaining display modes", () => {
  assert.deepEqual(paceTickLayout(0, "used"), { leftPct: 0, marginLeft: 0 });
  assert.deepEqual(paceTickLayout(50, "used"), { leftPct: 50, marginLeft: -1 });
  assert.deepEqual(paceTickLayout(100, "used"), { leftPct: 100, marginLeft: -2 });
  assert.deepEqual(paceTickLayout(0, "remaining"), { leftPct: 100, marginLeft: -2 });
  assert.deepEqual(paceTickLayout(40, "remaining"), { leftPct: 60, marginLeft: -1.2 });
  assert.deepEqual(paceTickLayout(100, "remaining"), { leftPct: 0, marginLeft: 0 });
});

test("returns null only when pace cannot be computed (unknown duration, missing/past reset, bad skew, retained)", () => {
  assert.equal(windowPace(weekly(30, 2 * DAY, "rolling"), now), null);
  assert.equal(windowPace(weekly(30, 8 * DAY), now), null);
  assert.equal(windowPace(weekly(30, 0), now), null);
  assert.equal(windowPace(weekly(30, -MINUTE), now), null);
  assert.equal(windowPace({ id: "weekly", label: "Weekly", usedPct: 0, resetsAt: null, durationSeconds: 604_800 }, now), null);
  assert.equal(windowPace(weekly(40, 3.5 * DAY), now, null), null);
  assert.equal(windowPace(weekly(-5, 3.5 * DAY), now), null);
  assert.equal(windowPace(weekly(Number.NaN, 3.5 * DAY), now), null);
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
  assert.equal(formatResetLabel(at(43 * MINUTE), false, now), "resets in 43m");
  assert.equal(formatResetLabel(at(2 * HOUR), false, now), "resets in 2h");
  assert.equal(formatResetLabel(at(HOUR + 12 * MINUTE), false, now), "resets in 1h 12m");
  assert.equal(formatResetLabel(at(DAY), false, now), "resets in 24h");
  assert.equal(formatResetLabel(at(4 * DAY + 23 * HOUR + 59 * MINUTE), false, now), "resets in 4d 23h");
  assert.equal(formatResetLabel(at(-1), true, now), "Reset time passed");
  assert.equal(formatRunsOutIn(30_000), "runs out in 0m");
  assert.equal(formatRunsOutIn(0), "runs out now");
});
