import assert from "node:assert/strict";
import { test } from "node:test";
import { CHIME_DEVICE_STORAGE_KEY, createChimeDeviceSwitch } from "../client/agent-chime/device.ts";

test("device chime switch defaults on, persists off per device, and notifies listeners", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const device = createChimeDeviceSwitch(storage);
  const seen: boolean[] = [];
  const stop = device.subscribe((v) => seen.push(v));

  assert.equal(device.enabled(), true);
  device.setEnabled(false);
  assert.equal(store.get(CHIME_DEVICE_STORAGE_KEY), "false");
  assert.equal(createChimeDeviceSwitch(storage).enabled(), false);
  stop();
  device.setEnabled(true);
  assert.equal(device.enabled(), true);
  assert.deepEqual(seen, [false]);
});

test("device chime switch falls back to memory without storage", () => {
  const device = createChimeDeviceSwitch(null);
  assert.equal(device.enabled(), true);
  device.setEnabled(false);
  assert.equal(device.enabled(), false);
});
