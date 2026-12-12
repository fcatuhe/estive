import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFeatureController,
  DEFAULT_ESTIVE_FEATURES,
  ESTIVE_FEATURE_GROUPS,
  ESTIVE_FEATURE_ITEMS,
  estiveFeaturesSchema,
} from "../shared/features.ts";

test("General defaults match expectations while opt-in features default to disabled", () => {
  assert.deepEqual(estiveFeaturesSchema.parse({}), {
    omarchyTheme: false,
    tokenRate: true,
    usagePace: true,
    agentChime: true,
    modelFallback: false,
    mcpServers: false,
    pageScroll: false,
    hostMonitor: false,
    agentAirial: false,
    telegramBridge: false,
    sidebarShortcuts: false,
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

  const withTheme = { ...DEFAULT_ESTIVE_FEATURES, omarchyTheme: true, pageScroll: true };
  controller.apply(withTheme);
  controller.apply(withTheme);
  assert.deepEqual(events, ["start:theme", "start:scroll"]);
  assert.deepEqual(controller.activeKeys, ["omarchyTheme", "pageScroll"]);

  controller.apply({ ...DEFAULT_ESTIVE_FEATURES, pageScroll: true });
  assert.deepEqual(events, ["start:theme", "start:scroll", "stop:theme"]);
  assert.deepEqual(controller.activeKeys, ["pageScroll"]);

  controller.apply(withTheme);
  assert.deepEqual(events, ["start:theme", "start:scroll", "stop:theme", "start:theme"]);

  controller.dispose();
  controller.apply(withTheme);
  assert.deepEqual(events, ["start:theme", "start:scroll", "stop:theme", "start:theme", "stop:scroll", "stop:theme"]);
  assert.deepEqual(controller.activeKeys, []);
});

test("every Estive feature belongs to one of the General, Workstation, or VPS settings groups", () => {
  const schemaKeys = Object.keys(estiveFeaturesSchema.shape).sort();
  const itemKeys = ESTIVE_FEATURE_ITEMS.map((item) => item.key).sort();
  assert.deepEqual(itemKeys, schemaKeys);

  assert.deepEqual(
    ESTIVE_FEATURE_GROUPS.map((group) => [
      group.id,
      ESTIVE_FEATURE_ITEMS.filter((item) => item.group === group.id).map((item) => item.key),
    ]),
    [
      ["general", ["tokenRate", "usagePace", "agentChime", "modelFallback", "mcpServers", "sidebarShortcuts"]],
      ["workstation", ["pageScroll", "omarchyTheme"]],
      ["vps", ["hostMonitor", "agentAirial", "telegramBridge"]],
    ],
  );
});
