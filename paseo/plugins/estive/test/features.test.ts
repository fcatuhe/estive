import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFeatureController,
  DEFAULT_ESTIVE_FEATURES,
  ESTIVE_FEATURE_GROUPS,
  ESTIVE_FEATURE_ITEMS,
  ESTIVE_FEATURE_OPTIONS,
  estiveFeatureFlagsSchema,
  estiveFeaturesSchema,
} from "../shared/features.ts";

test("General defaults match expectations while opt-in features default to disabled", () => {
  assert.deepEqual(estiveFeaturesSchema.parse({}), {
    omarchyTheme: false,
    tokenRate: true,
    usagePace: true,
    agentChime: true,
    agentChimePinnedOnly: false,
    modelFallback: false,
    pageScroll: false,
    hostMonitor: false,
    agentAirial: false,
    telegramBridge: false,
  });
});

test("feature controller starts, stops, and restarts modules idempotently and cleans up on dispose", () => {
  const events: string[] = [];
  const controller = createFeatureController({
    omarchyTheme: () => {
      events.push("start:theme");
      return () => events.push("stop:theme");
    },
    agentChime: () => {
      events.push("start:chime");
      return () => events.push("stop:chime");
    },
    pageScroll: () => {
      events.push("start:scroll");
      return () => events.push("stop:scroll");
    },
  });

  const withTheme = { ...DEFAULT_ESTIVE_FEATURES, omarchyTheme: true, pageScroll: true };
  controller.apply(withTheme);
  controller.apply(withTheme);
  controller.apply({ ...withTheme, agentChimePinnedOnly: true });
  assert.deepEqual(events, ["start:theme", "start:chime", "start:scroll"]);
  assert.deepEqual(controller.activeKeys, ["omarchyTheme", "agentChime", "pageScroll"]);

  controller.apply({ ...DEFAULT_ESTIVE_FEATURES, pageScroll: true });
  assert.deepEqual(events, ["start:theme", "start:chime", "start:scroll", "stop:theme"]);
  assert.deepEqual(controller.activeKeys, ["agentChime", "pageScroll"]);

  controller.apply(withTheme);
  assert.deepEqual(events, ["start:theme", "start:chime", "start:scroll", "stop:theme", "start:theme"]);

  controller.dispose();
  controller.apply(withTheme);
  assert.deepEqual(events, [
    "start:theme",
    "start:chime",
    "start:scroll",
    "stop:theme",
    "start:theme",
    "stop:chime",
    "stop:scroll",
    "stop:theme",
  ]);
  assert.deepEqual(controller.activeKeys, []);
});

test("every Estive feature belongs to one of the General, Workstation, or VPS settings groups", () => {
  const flagKeys = Object.keys(estiveFeatureFlagsSchema.shape).sort();
  const itemKeys = ESTIVE_FEATURE_ITEMS.map((item) => item.key).sort();
  assert.deepEqual(itemKeys, flagKeys);

  const optionKeys = Object.keys(estiveFeaturesSchema.shape)
    .filter((key) => !(key in estiveFeatureFlagsSchema.shape))
    .sort();
  assert.deepEqual(ESTIVE_FEATURE_OPTIONS.map((option) => option.key).sort(), optionKeys);
  assert.deepEqual(
    ESTIVE_FEATURE_OPTIONS.map((option) => [option.feature, option.key]),
    [["agentChime", "agentChimePinnedOnly"]],
  );

  assert.deepEqual(
    ESTIVE_FEATURE_GROUPS.map((group) => [
      group.id,
      ESTIVE_FEATURE_ITEMS.filter((item) => item.group === group.id).map((item) => item.key),
    ]),
    [
      ["general", ["tokenRate", "usagePace", "agentChime", "modelFallback"]],
      ["workstation", ["pageScroll", "omarchyTheme"]],
      ["vps", ["hostMonitor", "agentAirial", "telegramBridge"]],
    ],
  );
});
