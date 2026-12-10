import assert from "node:assert/strict";
import { test } from "node:test";
import { createFeatureController, DEFAULT_ESTIVE_FEATURES, estiveFeaturesSchema } from "../shared/features.ts";

test("all five Estive features default to enabled", () => {
  assert.deepEqual(estiveFeaturesSchema.parse({}), {
    omarchyTheme: true,
    tokenRate: true,
    usagePace: true,
    agentChime: true,
    pageScroll: true,
  });
});

test("feature controller starts, stops, and restarts modules idempotently and cleans up on dispose", () => {
  const events: string[] = [];
  const controller = createFeatureController({
    omarchyTheme: () => {
      events.push("start:theme");
      return () => events.push("stop:theme");
    },
    pageScroll: () => {
      events.push("start:scroll");
      return () => events.push("stop:scroll");
    },
  });

  controller.apply(DEFAULT_ESTIVE_FEATURES);
  controller.apply(DEFAULT_ESTIVE_FEATURES);
  assert.deepEqual(events, ["start:theme", "start:scroll"]);
  assert.deepEqual(controller.activeKeys, ["omarchyTheme", "pageScroll"]);

  controller.apply({ ...DEFAULT_ESTIVE_FEATURES, omarchyTheme: false });
  assert.deepEqual(events, ["start:theme", "start:scroll", "stop:theme"]);
  assert.deepEqual(controller.activeKeys, ["pageScroll"]);

  controller.apply({ ...DEFAULT_ESTIVE_FEATURES, omarchyTheme: true });
  assert.deepEqual(events, ["start:theme", "start:scroll", "stop:theme", "start:theme"]);

  controller.dispose();
  controller.apply(DEFAULT_ESTIVE_FEATURES);
  assert.deepEqual(events, ["start:theme", "start:scroll", "stop:theme", "start:theme", "stop:scroll", "stop:theme"]);
  assert.deepEqual(controller.activeKeys, []);
});
