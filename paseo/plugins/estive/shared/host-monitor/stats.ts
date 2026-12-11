import { defineRpc, defineSettings, type RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";

export const SAMPLE_INTERVAL_MS = 5_000;
export const HISTORY_LENGTH = 36;

export const hostRoleSchema = z.enum(["vps", "workstation"]);
export type HostRole = z.infer<typeof hostRoleSchema>;

export const hostMonitorPreferences = defineSettings({
  id: "host-monitor",
  scope: "device",
  version: 1,
  schema: z.object({
    serverId: z.string().nullable().default(null),
  }),
});

export const hostSampleSchema = z.object({
  at: z.number(),
  cpuPercent: z.number(),
  memoryPercent: z.number(),
  iowaitPercent: z.number().optional(),
  stealPercent: z.number().optional(),
});

export const diskUsageSchema = z.object({
  mount: z.string(),
  device: z.string(),
  fsType: z.string(),
  totalBytes: z.number(),
  usedBytes: z.number(),
  /** Free space an unprivileged user can still write; excludes blocks reserved for root. */
  availableBytes: z.number(),
});

export const memoryUsageSchema = z.object({
  totalBytes: z.number(),
  /** Memory in use and not reclaimable: what the RAM percentage shows. */
  usedBytes: z.number(),
  /** Reclaimable file/buffer cache (macOS file-backed + purgeable, Linux Buffers + Cached). */
  cachedBytes: z.number().nullable(),
  /** macOS: the kernel's memory pressure level; when present it, not the percentage, sets the color. */
  pressure: z.enum(["normal", "warning", "critical"]).nullable(),
  swapTotalBytes: z.number().optional(),
  swapUsedBytes: z.number().optional(),
});

export const hostStatsSchema = z.object({
  hostname: z.string(),
  platform: z.string(),
  role: hostRoleSchema.optional(),
  uptimeSeconds: z.number(),
  cpuCount: z.number(),
  cpuModel: z.string(),
  loadAverage: z.tuple([z.number(), z.number(), z.number()]),
  memory: memoryUsageSchema,
  disks: z.array(diskUsageSchema),
  sampleIntervalMs: z.number(),
  current: hostSampleSchema,
  history: z.array(hostSampleSchema),
});

export const hostMonitorStatsRpc = defineRpc({
  name: "estive.host-monitor.stats",
  input: z.object({}),
  output: hostStatsSchema.nullable(),
});

export type HostSample = z.infer<typeof hostSampleSchema>;
export type DiskUsage = z.infer<typeof diskUsageSchema>;
export type MemoryUsage = z.infer<typeof memoryUsageSchema>;
export type MemoryPressure = NonNullable<MemoryUsage["pressure"]>;
export type HostStats = NonNullable<RpcOutput<typeof hostMonitorStatsRpc>>;
export type Severity = MemoryPressure;

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];

export function percentSeverity(percent: number): Severity {
  if (percent >= 90) return "critical";
  if (percent >= 70) return "warning";
  return "normal";
}

export function rttSeverity(rttMs: number): Severity {
  if (rttMs >= 300) return "critical";
  if (rttMs >= 100) return "warning";
  return "normal";
}

export function loadSeverity(load1m: number, cpuCount: number): Severity {
  if (cpuCount <= 0) return "normal";
  const ratio = load1m / cpuCount;
  if (ratio >= 1.5) return "critical";
  if (ratio >= 1) return "warning";
  return "normal";
}

export function swapPercent(memory: Pick<MemoryUsage, "swapUsedBytes" | "swapTotalBytes">): number | null {
  return memory.swapTotalBytes && memory.swapTotalBytes > 0
    ? (Math.max(memory.swapUsedBytes ?? 0, 0) / memory.swapTotalBytes) * 100
    : null;
}

export function memoryPercent(memory: Pick<MemoryUsage, "usedBytes" | "totalBytes">): number {
  return memory.totalBytes > 0 ? (memory.usedBytes / memory.totalBytes) * 100 : 0;
}

export function memorySeverity(memory: MemoryUsage): Severity {
  return memory.pressure ?? percentSeverity(memoryPercent(memory));
}

/** Like df: the share of space a user can fill, so 100% means no writable room remains. */
export function diskPercent(disk: Pick<DiskUsage, "usedBytes" | "availableBytes">): number {
  const usable = disk.usedBytes + disk.availableBytes;
  return usable > 0 ? (disk.usedBytes / usable) * 100 : 0;
}

export function sumDisks(disks: readonly DiskUsage[]) {
  const sum = { totalBytes: 0, usedBytes: 0, availableBytes: 0 };
  for (const disk of disks) {
    sum.totalBytes += disk.totalBytes;
    sum.usedBytes += disk.usedBytes;
    sum.availableBytes += disk.availableBytes;
  }
  return { ...sum, percent: diskPercent(sum) };
}

export function formatPercent(percent: number): string {
  const clamped = Math.min(Math.max(percent, 0), 100);
  if (clamped < 10 && clamped > 0) return `${clamped.toFixed(1)}%`;
  return `${Math.round(clamped)}%`;
}

/** Load average as a share of total CPU capacity; may exceed 100% under saturation. */
export function formatLoadPercent(load: number, cpuCount: number): string {
  if (cpuCount <= 0) return "0%";
  return `${Math.round((Math.max(load, 0) / cpuCount) * 100)}%`;
}

export function formatBytes(bytes: number): string {
  let value = Math.max(bytes, 0);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`;
}

/** Shares one unit suffix when both values land in the same unit ("2.4 / 3.7 GiB"). */
export function formatBytesPair(usedBytes: number, totalBytes: number): string {
  const used = formatBytes(usedBytes);
  const total = formatBytes(totalBytes);
  const [usedVal, usedUnit] = used.split(" ");
  const [totalVal, totalUnit] = total.split(" ");
  return usedUnit && usedUnit === totalUnit ? `${usedVal} / ${totalVal} ${totalUnit}` : `${used} / ${total}`;
}

export function formatPlatformShort(platform: string): string {
  const trimmed = platform.trim();
  if (/^Darwin\b/i.test(trimmed)) return "macOS";
  if (/^Windows/i.test(trimmed)) return "Windows";
  const linux = /^Linux\s+(\d+\.\d+)/i.exec(trimmed);
  return linux?.[1] ? `Linux ${linux[1]}` : trimmed;
}

export function seriesStats(values: readonly number[]): { avg: number; max: number } | null {
  if (values.length === 0) return null;
  let sum = 0;
  let max = -Infinity;
  for (const value of values) {
    sum += value;
    if (value > max) max = value;
  }
  return { avg: sum / values.length, max };
}

export function formatUptime(seconds: number): string {
  const totalMinutes = Math.floor(Math.max(seconds, 0) / 60);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function formatRtt(rttMs: number): string {
  const safe = Math.max(0, rttMs);
  if (safe >= 1000) return `${(safe / 1000).toFixed(1)}s`;
  return `${Math.round(safe)}ms`;
}

export function formatAge(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h`;
}

/** Scales values to 0-100 with a minimum ceiling so tiny idle fluctuations stay visually calm. */
export function scaleToCeiling(values: readonly number[], minCeiling = 100): number[] {
  const ceiling = Math.max(minCeiling, ...values);
  return values.map((value) => (Math.max(0, value) / ceiling) * 100);
}
