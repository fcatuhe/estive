import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFeatureController,
  DEFAULT_ESTIVE_FEATURES,
  ESTIVE_FEATURE_GROUPS,
  ESTIVE_FEATURE_ITEMS,
  ESTIVE_SETTINGS_SCREENS,
  estiveFeaturesSchema,
} from "../shared/features.ts";

test("General defaults match expectations while opt-in features default to disabled", () => {
  assert.deepEqual(estiveFeaturesSchema.parse({}), {
    tokenRate: true,
    usagePace: true,
    modelFallback: false,
    mcpServers: false,
    hostMonitor: false,
    agentAirial: false,
    telegramBridge: false,
    agentPolicy: false,
    autoTabName: false,
    remoteScreen: false,
  });

  // Legacy host configs with former device-moved toggles still parse cleanly.
  assert.deepEqual(
    estiveFeaturesSchema.parse({ agentChime: true, omarchyTheme: true, pageScroll: true, sidebarShortcuts: true }),
    DEFAULT_ESTIVE_FEATURES,
  );
});

test("feature controller starts, stops, and restarts modules idempotently and cleans up on dispose", () => {
  const events: string[] = [];
  const controller = createFeatureController({
    hostMonitor: () => {
      events.push("start:monitor");
      return () => events.push("stop:monitor");
    },
    autoTabName: () => {
      events.push("start:tabname");
      return () => events.push("stop:tabname");
    },
  });

  const withBoth = { ...DEFAULT_ESTIVE_FEATURES, hostMonitor: true, autoTabName: true };
  controller.apply(withBoth);
  controller.apply(withBoth);
  assert.deepEqual(events, ["start:monitor", "start:tabname"]);
  assert.deepEqual(controller.activeKeys, ["hostMonitor", "autoTabName"]);

  controller.apply({ ...DEFAULT_ESTIVE_FEATURES, autoTabName: true });
  assert.deepEqual(events, ["start:monitor", "start:tabname", "stop:monitor"]);
  assert.deepEqual(controller.activeKeys, ["autoTabName"]);

  controller.apply(withBoth);
  assert.deepEqual(events, ["start:monitor", "start:tabname", "stop:monitor", "start:monitor"]);

  controller.dispose();
  controller.apply(withBoth);
  assert.deepEqual(events, ["start:monitor", "start:tabname", "stop:monitor", "start:monitor", "stop:tabname", "stop:monitor"]);
  assert.deepEqual(controller.activeKeys, []);
});

test("every Estive feature belongs to one of the Platform or Interface settings groups in canonical menu order", () => {
  const schemaKeys = Object.keys(estiveFeaturesSchema.shape).sort();
  const itemKeys = ESTIVE_FEATURE_ITEMS.map((item) => item.key).sort();
  assert.deepEqual(itemKeys, schemaKeys);

  assert.deepEqual(
    ESTIVE_FEATURE_GROUPS.map((group) => [
      group.id,
      ESTIVE_FEATURE_ITEMS.filter((item) => item.group === group.id).map((item) => item.key),
    ]),
    [
      ["platform", ["modelFallback", "mcpServers", "agentAirial", "telegramBridge", "agentPolicy"]],
      ["interface", ["usagePace", "tokenRate", "hostMonitor", "autoTabName", "remoteScreen"]],
    ],
  );

  assert.deepEqual(
    ESTIVE_SETTINGS_SCREENS.map((screen) => screen.title),
    ["Estive", "Lineup", "MCP", "Airial", "Telegram"],
  );
});
