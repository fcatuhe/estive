import {
  CHIME_DEVICE_STORAGE_KEY,
  chimeDevice,
  createDeviceSwitch,
  createDeviceSwitchBus,
  type DeviceSwitch,
  type KeyValueStorage,
} from "../device-settings.ts";

export { CHIME_DEVICE_STORAGE_KEY, chimeDevice, type KeyValueStorage };
export type ChimeDeviceSwitch = DeviceSwitch;

export function createChimeDeviceSwitch(storage?: KeyValueStorage | null): ChimeDeviceSwitch {
  return createDeviceSwitch({
    key: CHIME_DEVICE_STORAGE_KEY,
    defaultValue: true,
    storage,
    bus: createDeviceSwitchBus(),
  });
}
