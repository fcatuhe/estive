// Per-device switches stored in the client app rather than on any host.
// Listeners are shared on globalThis so toggling a device switch from one host's
// Settings screen immediately updates every connected Estive instance in this app.

export const CHIME_DEVICE_STORAGE_KEY = "estive.chime.device.enabled";
export const CHIME_PINNED_ONLY_STORAGE_KEY = "estive.chime.device.pinnedWorkspacesOnly";
export const PAGE_SCROLL_DEVICE_STORAGE_KEY = "estive.pageScroll.device.enabled";
export const OMARCHY_THEME_DEVICE_STORAGE_KEY = "estive.omarchyTheme.device.enabled";
export const SIDEBAR_SHORTCUTS_DEVICE_STORAGE_KEY = "estive.sidebarShortcuts.device.enabled";

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DeviceSwitch {
  enabled(): boolean;
  setEnabled(value: boolean): void;
  subscribe(listener: (value: boolean) => void): () => void;
}

export interface DeviceSwitchBus {
  memory: Map<string, boolean>;
  listeners: Map<string, Set<(value: boolean) => void>>;
}

const DEVICE_BUS_SLOT = Symbol.for("estive.deviceSettings.v1");

export function createDeviceSwitchBus(): DeviceSwitchBus {
  return {
    memory: new Map(),
    listeners: new Map(),
  };
}

function sharedBus(): DeviceSwitchBus {
  const root = globalThis as unknown as Record<PropertyKey, unknown>;
  let bus = root[DEVICE_BUS_SLOT] as DeviceSwitchBus | undefined;
  if (!bus) {
    bus = createDeviceSwitchBus();
    root[DEVICE_BUS_SLOT] = bus;
  }
  return bus;
}

function defaultStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function createDeviceSwitch(options: {
  key: string;
  defaultValue: boolean;
  storage?: KeyValueStorage | null;
  bus?: DeviceSwitchBus;
}): DeviceSwitch {
  const { key, defaultValue } = options;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const bus = options.bus ?? sharedBus();

  const readMemory = () => bus.memory.get(key) ?? defaultValue;

  const read = () => {
    if (!storage) return readMemory();
    try {
      const raw = storage.getItem(key);
      if (raw === "true") return true;
      if (raw === "false") return false;
      return defaultValue;
    } catch {
      return readMemory();
    }
  };

  return {
    enabled: read,
    setEnabled(value) {
      bus.memory.set(key, value);
      try {
        storage?.setItem(key, String(value));
      } catch {}
      const group = bus.listeners.get(key);
      if (!group) return;
      for (const listener of group) listener(value);
    },
    subscribe(listener) {
      let group = bus.listeners.get(key);
      if (!group) {
        group = new Set();
        bus.listeners.set(key, group);
      }
      group.add(listener);
      return () => {
        group.delete(listener);
        if (group.size === 0) bus.listeners.delete(key);
      };
    },
  };
}

export function bindDeviceFeature(sw: DeviceSwitch, start: () => () => void): () => void {
  let stop: (() => void) | null = null;
  const sync = (enabled: boolean) => {
    if (enabled && !stop) {
      stop = start();
    } else if (!enabled && stop) {
      const cleanup = stop;
      stop = null;
      cleanup();
    }
  };
  sync(sw.enabled());
  const unsubscribe = sw.subscribe(sync);
  return () => {
    unsubscribe();
    if (stop) {
      const cleanup = stop;
      stop = null;
      cleanup();
    }
  };
}

export const chimeDevice = createDeviceSwitch({
  key: CHIME_DEVICE_STORAGE_KEY,
  defaultValue: true,
});

export const chimePinnedOnlyDevice = createDeviceSwitch({
  key: CHIME_PINNED_ONLY_STORAGE_KEY,
  defaultValue: true,
});

export const pageScrollDevice = createDeviceSwitch({
  key: PAGE_SCROLL_DEVICE_STORAGE_KEY,
  defaultValue: true,
});

export const omarchyThemeDevice = createDeviceSwitch({
  key: OMARCHY_THEME_DEVICE_STORAGE_KEY,
  defaultValue: true,
});

export const sidebarShortcutsDevice = createDeviceSwitch({
  key: SIDEBAR_SHORTCUTS_DEVICE_STORAGE_KEY,
  defaultValue: true,
});
