import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import {
  type DiskUsage,
  HISTORY_LENGTH,
  type HostRole,
  type HostSample,
  type HostStats,
  type MemoryPressure,
  type MemoryUsage,
  SAMPLE_INTERVAL_MS,
} from "../../shared/host-monitor/stats.ts";

const execFileAsync = promisify(execFile);

const DISK_INTERVAL_MS = 30_000;
const IGNORED_DISK_FS = new Set(["squashfs", "iso9660", "udf", "erofs"]);
const IGNORED_MOUNT_PREFIXES = ["/boot", "/efi", "/snap", "/run", "/var/lib/docker", "/var/lib/containers"];
const MAC_COMMAND_TIMEOUT_MS = 1_500;
const MAC_PRESSURE_LEVELS: Record<string, MemoryPressure> = { "1": "normal", "2": "warning", "4": "critical" };

export interface CpuTimes {
  idle: number;
  iowait: number;
  steal: number;
  total: number;
}

export interface ProcMemInfo {
  availableBytes: number;
  cachedBytes: number | null;
  swapTotalBytes: number | null;
  swapUsedBytes: number | null;
}

export interface MountEntry {
  device: string;
  mount: string;
  fsType: string;
}

/** Linux /proc/stat aggregate line: iowait counts as idle, hypervisor steal counts as busy. */
export function parseProcCpuLine(line: string): CpuTimes | null {
  if (!line.startsWith("cpu ")) return null;
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = line
    .trim()
    .split(/\s+/)
    .slice(1)
    .map(Number);
  return {
    idle: idle + iowait,
    iowait,
    steal,
    total: user + nice + system + idle + iowait + irq + softirq + steal,
  };
}

function readCpuTimes(): CpuTimes {
  try {
    const firstLine = readFileSync("/proc/stat", "utf8").split("\n", 1)[0] ?? "";
    const parsed = parseProcCpuLine(firstLine);
    if (parsed) return parsed;
  } catch {
    // Non-Linux hosts fall back to os.cpus().
  }
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const { user, nice, sys, idle: cpuIdle, irq } = cpu.times;
    idle += cpuIdle;
    total += user + nice + sys + cpuIdle + irq;
  }
  return { idle, iowait: 0, steal: 0, total };
}

function readMemInfoBytes(meminfo: string, field: string): number | null {
  const match = new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(meminfo);
  return match ? Number(match[1]) * 1024 : null;
}

export function parseProcMemAvailable(meminfo: string): number | null {
  return readMemInfoBytes(meminfo, "MemAvailable");
}

export function parseProcMemInfo(meminfo: string): ProcMemInfo | null {
  const availableBytes = readMemInfoBytes(meminfo, "MemAvailable");
  if (availableBytes === null) return null;
  const buffers = readMemInfoBytes(meminfo, "Buffers");
  const cached = readMemInfoBytes(meminfo, "Cached");
  const cachedBytes = buffers !== null || cached !== null ? (buffers ?? 0) + (cached ?? 0) : null;
  const swapTotal = readMemInfoBytes(meminfo, "SwapTotal");
  const swapFree = readMemInfoBytes(meminfo, "SwapFree");
  const swapTotalBytes = swapTotal !== null && swapTotal > 0 ? swapTotal : null;
  const swapUsedBytes = swapTotalBytes !== null && swapFree !== null ? Math.max(swapTotalBytes - swapFree, 0) : null;
  return { availableBytes, cachedBytes, swapTotalBytes, swapUsedBytes };
}

function readMemory(): MemoryUsage {
  const totalBytes = os.totalmem();
  let info: ProcMemInfo | null = null;
  try {
    info = parseProcMemInfo(readFileSync("/proc/meminfo", "utf8"));
  } catch {
    // Non-Linux hosts fall back to os.freemem().
  }
  const usedBytes = info !== null ? totalBytes - info.availableBytes : totalBytes - os.freemem();
  return {
    totalBytes,
    usedBytes: Math.min(Math.max(usedBytes, 0), totalBytes),
    cachedBytes: info?.cachedBytes ?? null,
    pressure: null,
    ...(info?.swapTotalBytes != null && info.swapUsedBytes != null
      ? { swapTotalBytes: info.swapTotalBytes, swapUsedBytes: info.swapUsedBytes }
      : {}),
  };
}

export function parseVmStat(output: string): { pageSize: number; pages: Map<string, number> } | null {
  const pageSize = /page size of (\d+) bytes/.exec(output);
  if (!pageSize) return null;
  const pages = new Map<string, number>();
  for (const line of output.split("\n")) {
    const match = /^"?([^":]+)"?:\s+(\d+)\.?$/.exec(line.trim());
    if (match?.[1] && match[2]) pages.set(match[1], Number(match[2]));
  }
  return { pageSize: Number(pageSize[1]), pages };
}

export function macMemoryFromVmStat(output: string, totalBytes: number): Omit<MemoryUsage, "pressure"> | null {
  const parsed = parseVmStat(output);
  if (!parsed) return null;
  const { pageSize, pages } = parsed;
  const anonymous = pages.get("Anonymous pages");
  const fileBacked = pages.get("File-backed pages");
  const wired = pages.get("Pages wired down");
  const compressor = pages.get("Pages occupied by compressor");
  if (anonymous === undefined || fileBacked === undefined || wired === undefined || compressor === undefined) {
    return null;
  }
  const purgeable = pages.get("Pages purgeable") ?? 0;
  const clamp = (bytes: number) => Math.min(Math.max(bytes, 0), totalBytes);
  return {
    totalBytes,
    usedBytes: clamp((Math.max(anonymous - purgeable, 0) + wired + compressor) * pageSize),
    cachedBytes: clamp((fileBacked + purgeable) * pageSize),
  };
}

async function readMacPressure(): Promise<MemoryPressure | null> {
  try {
    const { stdout } = await execFileAsync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], {
      timeout: MAC_COMMAND_TIMEOUT_MS,
    });
    return MAC_PRESSURE_LEVELS[stdout.trim()] ?? null;
  } catch {
    return null;
  }
}

async function readMacMemory(): Promise<MemoryUsage | null> {
  const totalBytes = os.totalmem();
  const [vmStat, pressure] = await Promise.all([
    execFileAsync("/usr/bin/vm_stat", [], { timeout: MAC_COMMAND_TIMEOUT_MS }).then(
      ({ stdout }) => stdout,
      () => null,
    ),
    readMacPressure(),
  ]);
  const memory = vmStat === null ? null : macMemoryFromVmStat(vmStat, totalBytes);
  return memory ? { ...memory, pressure } : null;
}

function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

function isIgnoredMount(mount: string): boolean {
  return IGNORED_MOUNT_PREFIXES.some((prefix) => mount === prefix || mount.startsWith(`${prefix}/`));
}

/** Deduplicates block-backed (and ZFS) mounts by shortest mount path per device, skipping boot/runtime mounts. */
export function parseLocalMounts(mountsRaw: string, platform: NodeJS.Platform = process.platform): MountEntry[] {
  const byDevice = new Map<string, MountEntry>();
  for (const line of mountsRaw.split("\n")) {
    const [device, mount, fsType] = line.split(" ").map(unescapeMountField);
    if (!device || !mount || !fsType || IGNORED_DISK_FS.has(fsType) || isIgnoredMount(mount)) continue;
    if (!device.startsWith("/dev/") && fsType !== "zfs") continue;
    const seen = byDevice.get(device);
    if (!seen || mount.length < seen.mount.length) {
      byDevice.set(device, { device, mount, fsType });
    }
  }
  if (byDevice.size === 0) {
    return [{ device: "", mount: "/", fsType: platform === "darwin" ? "apfs" : "" }];
  }
  return [...byDevice.values()].sort((a, b) => a.mount.localeCompare(b.mount));
}

function readLocalMounts(): MountEntry[] {
  let raw = "";
  try {
    raw = readFileSync("/proc/mounts", "utf8");
  } catch {
    // Non-Linux hosts fall back to root filesystem.
  }
  return parseLocalMounts(raw);
}

async function readDisks(): Promise<DiskUsage[]> {
  const disks = await Promise.all(
    readLocalMounts().map(async ({ device, mount, fsType }): Promise<DiskUsage | null> => {
      try {
        const fs = await statfs(mount);
        if (fs.blocks === 0) return null;
        const totalBytes = fs.blocks * fs.bsize;
        return {
          mount,
          device,
          fsType,
          totalBytes,
          usedBytes: totalBytes - fs.bfree * fs.bsize,
          availableBytes: fs.bavail * fs.bsize,
        };
      } catch {
        return null;
      }
    }),
  );
  return disks.filter((disk): disk is DiskUsage => disk !== null);
}

const IDLE_PAUSE_MS = 60_000;

export function detectHostRole(platform: string, env: Record<string, string | undefined>): HostRole {
  if (platform === "darwin" || platform === "win32") return "workstation";
  if (env.WAYLAND_DISPLAY || env.DISPLAY) return "workstation";
  return "vps";
}

export function startSampler(options: { idlePauseMs?: number } = {}): { read(): Promise<HostStats>; stop(): void } {
  const idlePauseMs = options.idlePauseMs ?? IDLE_PAUSE_MS;
  const isMac = process.platform === "darwin";
  const staticRole = detectHostRole(process.platform, process.env);
  const history: HostSample[] = [];
  const staticCpus = os.cpus();
  const staticCpuCount = staticCpus.length;
  const staticCpuModel = staticCpus[0]?.model ?? "unknown";
  const staticHostname = os.hostname();
  const staticPlatform = `${os.type()} ${os.release()}`;

  let previousCpu: CpuTimes | null = null;
  let disks: DiskUsage[] = [];
  let diskRead: Promise<void> | null = null;
  let macMemory: MemoryUsage | null = null;
  let macMemoryRead: Promise<void> | null = null;
  let memory = readMemory();
  let timer: ReturnType<typeof setInterval> | null = null;
  let diskTimer: ReturnType<typeof setInterval> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let firstSample: Promise<void> | null = null;
  let stopped = false;

  const refreshMacMemory = () => {
    macMemoryRead ??= readMacMemory()
      .then((next) => {
        if (next) macMemory = next;
      })
      .finally(() => {
        macMemoryRead = null;
      });
    return macMemoryRead;
  };

  const tick = () => {
    const now = Date.now();
    const cpu = readCpuTimes();
    const prev = previousCpu ?? cpu;
    const totalDelta = cpu.total - prev.total;
    if (isMac) void refreshMacMemory();
    memory = macMemory ?? readMemory();

    const share = (delta: number) => (totalDelta > 0 ? Math.min(Math.max((delta / totalDelta) * 100, 0), 100) : 0);
    const iowaitPercent = share(cpu.iowait - prev.iowait);
    const stealPercent = share(cpu.steal - prev.steal);
    const sample: HostSample = {
      at: now,
      cpuPercent: share(totalDelta - (cpu.idle - prev.idle)),
      memoryPercent: memory.totalBytes > 0 ? (memory.usedBytes / memory.totalBytes) * 100 : 0,
      ...(iowaitPercent > 0 ? { iowaitPercent } : {}),
      ...(stealPercent > 0 ? { stealPercent } : {}),
    };
    history.push(sample);
    if (history.length > HISTORY_LENGTH) history.shift();
    previousCpu = cpu;
  };

  const refreshDisks = () => {
    if (diskRead) return;
    diskRead = readDisks()
      .then((next) => {
        disks = next;
      })
      .catch(() => {})
      .finally(() => {
        diskRead = null;
      });
  };

  const pauseTimers = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (diskTimer) {
      clearInterval(diskTimer);
      diskTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const bumpActivity = () => {
    if (stopped) return;
    if (!timer) {
      previousCpu = readCpuTimes();
      firstSample = isMac ? refreshMacMemory().then(tick) : Promise.resolve(tick());
      refreshDisks();
      timer = setInterval(tick, SAMPLE_INTERVAL_MS);
      diskTimer = setInterval(refreshDisks, DISK_INTERVAL_MS);
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      pauseTimers();
    }, idlePauseMs);
  };

  return {
    async read() {
      bumpActivity();
      if (firstSample) await firstSample;
      const [one = 0, five = 0, fifteen = 0] = os.loadavg();
      const current = history[history.length - 1];
      return {
        hostname: staticHostname,
        platform: staticPlatform,
        role: staticRole,
        uptimeSeconds: os.uptime(),
        cpuCount: staticCpuCount,
        cpuModel: staticCpuModel,
        loadAverage: [one, five, fifteen],
        memory,
        disks,
        sampleIntervalMs: SAMPLE_INTERVAL_MS,
        current: current ?? {
          at: Date.now(),
          cpuPercent: 0,
          memoryPercent: 0,
        },
        history: [...history],
      };
    },
    stop() {
      stopped = true;
      pauseTimers();
    },
  };
}
