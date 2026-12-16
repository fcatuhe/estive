// Per-device chime switch. Host settings are shared by every client of a host, so the
// "play on this device" choice lives in the client's own storage instead.

export const CHIME_DEVICE_STORAGE_KEY = "estive.chime.device.enabled";

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ChimeDeviceSwitch {
  enabled(): boolean;
  setEnabled(value: boolean): void;
  subscribe(listener: (value: boolean) => void): () => void;
}

function defaultStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function createChimeDeviceSwitch(storage: KeyValueStorage | null = defaultStorage()): ChimeDeviceSwitch {
  const listeners = new Set<(value: boolean) => void>();
  let memory = true;

  const read = () => {
    if (!storage) return memory;
    try {
      return storage.getItem(CHIME_DEVICE_STORAGE_KEY) !== "false";
    } catch {
      return memory;
    }
  };

  return {
    enabled: read,
    setEnabled(value) {
      memory = value;
      try {
        storage?.setItem(CHIME_DEVICE_STORAGE_KEY, String(value));
      } catch {}
      for (const listener of listeners) listener(value);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const chimeDevice = createChimeDeviceSwitch();
