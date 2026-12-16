import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHostMonitorRegistry, type HostMonitorPeer, resolveMonitorPeer, sortMonitorPeers } from "../client/host-monitor/registry.ts";
import { parseActiveServerId } from "../client/sidebar-shortcuts/registry.ts";
import {
  detectHostRole,
  macMemoryFromVmStat,
  parseLocalMounts,
  parseProcCpuLine,
  parseProcMemAvailable,
  parseProcMemInfo,
  parseVmStat,
  startSampler,
} from "../server/host-monitor/sampler.ts";
import {
  diskPercent,
  formatAge,
  formatBytes,
  formatBytesPair,
  formatLoadPercent,
  formatPercent,
  formatPlatformShort,
  formatRtt,
  formatUptime,
  loadSeverity,
  memoryPercent,
  memorySeverity,
  percentSeverity,
  rttSeverity,
  scaleToCeiling,
  seriesStats,
  sumDisks,
  swapPercent,
} from "../shared/host-monitor/stats.ts";

describe("host-monitor shared math & formatting", () => {
  it("maps percent and RTT thresholds to severity levels", () => {
    assert.equal(percentSeverity(0), "normal");
    assert.equal(percentSeverity(69.9), "normal");
    assert.equal(percentSeverity(70), "warning");
    assert.equal(percentSeverity(89.9), "warning");
    assert.equal(percentSeverity(90), "critical");

    assert.equal(rttSeverity(18), "normal");
    assert.equal(rttSeverity(99.9), "normal");
    assert.equal(rttSeverity(100), "warning");
    assert.equal(rttSeverity(299), "warning");
    assert.equal(rttSeverity(300), "critical");
  });

  it("prefers macOS memory pressure over raw percentage when present", () => {
    assert.equal(memorySeverity({ totalBytes: 100, usedBytes: 95, cachedBytes: 10, pressure: "normal" }), "normal");
    assert.equal(memorySeverity({ totalBytes: 100, usedBytes: 40, cachedBytes: 10, pressure: "warning" }), "warning");
    assert.equal(memorySeverity({ totalBytes: 100, usedBytes: 92, cachedBytes: null, pressure: null }), "critical");
    assert.equal(memoryPercent({ totalBytes: 0, usedBytes: 0 }), 0);
  });

  it("computes df-style disk percentages and aggregates multiple disks", () => {
    const disks = [
      { mount: "/", device: "/dev/vda1", fsType: "ext4", totalBytes: 1000, usedBytes: 400, availableBytes: 500 },
      { mount: "/data", device: "/dev/vdb1", fsType: "ext4", totalBytes: 1000, usedBytes: 100, availableBytes: 900 },
    ];
    assert.equal(Math.round(diskPercent(disks[0]!)), 44);
    const total = sumDisks(disks);
    assert.equal(total.totalBytes, 2000);
    assert.equal(total.usedBytes, 500);
    assert.equal(total.availableBytes, 1400);
    assert.equal(Math.round(total.percent), 26);
  });

  it("formats percents, bytes, uptime, RTT, and offline age cleanly", () => {
    assert.equal(formatPercent(0), "0%");
    assert.equal(formatPercent(0.42), "0.4%");
    assert.equal(formatPercent(9.94), "9.9%");
    assert.equal(formatPercent(10), "10%");
    assert.equal(formatPercent(120), "100%");

    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1536), "1.5 KiB");
    assert.equal(formatBytes(2.5 * 1024 ** 3), "2.5 GiB");

    assert.equal(formatUptime(45 * 60), "45m");
    assert.equal(formatUptime(3 * 3600 + 12 * 60), "3h 12m");
    assert.equal(formatUptime(2 * 86400 + 5 * 3600), "2d 5h");

    assert.equal(formatRtt(17.6), "18ms");
    assert.equal(formatRtt(1240), "1.2s");

    assert.equal(formatAge(14_500), "14s");
    assert.equal(formatAge(125_000), "2m");
    assert.equal(formatAge(7_300_000), "2h");
  });

  it("scales sparkline values with a minimum ceiling", () => {
    assert.deepEqual(scaleToCeiling([10, 25, 50], 100), [10, 25, 50]);
    assert.deepEqual(scaleToCeiling([50, 200], 100), [25, 100]);
  });

  it("computes load severity, swap percent, compact byte pairs, short platforms, and series stats", () => {
    assert.equal(loadSeverity(0.8, 2), "normal");
    assert.equal(loadSeverity(2.0, 2), "warning");
    assert.equal(loadSeverity(3.1, 2), "critical");
    assert.equal(loadSeverity(5, 0), "normal");

    assert.equal(formatLoadPercent(0.44, 2), "22%");
    assert.equal(formatLoadPercent(2, 2), "100%");
    assert.equal(formatLoadPercent(3, 2), "150%");
    assert.equal(formatLoadPercent(1, 0), "0%");

    assert.equal(swapPercent({ swapTotalBytes: 0, swapUsedBytes: 0 }), null);
    assert.equal(swapPercent({ swapTotalBytes: 2000, swapUsedBytes: 1000 }), 50);

    assert.equal(formatBytesPair(2.4 * 1024 ** 3, 3.7 * 1024 ** 3), "2.4 / 3.7 GiB");
    assert.equal(formatBytesPair(512 * 1024 ** 2, 1.9 * 1024 ** 3), "512 MiB / 1.9 GiB");

    assert.equal(formatPlatformShort("Linux 6.12.121+deb13-arm64"), "Linux 6.12");
    assert.equal(formatPlatformShort("Darwin 24.1.0"), "macOS");
    assert.equal(formatPlatformShort("Windows_NT 10.0.22631"), "Windows");

    assert.equal(seriesStats([]), null);
    assert.deepEqual(seriesStats([10, 20, 60]), { avg: 30, max: 60 });
  });
});

describe("host-monitor system parsers", () => {
  it("parses Linux /proc/stat CPU line counting iowait as idle and steal as busy", () => {
    const parsed = parseProcCpuLine("cpu  100 10 40 800 20 5 5 20 0 0");
    assert.deepEqual(parsed, { idle: 820, iowait: 20, steal: 20, total: 1000 });
    assert.equal(parseProcCpuLine("cpu0 10 0 0 90"), null);
  });

  it("parses MemAvailable, cache, and swap from /proc/meminfo", () => {
    const sample = [
      "MemTotal:       16384000 kB",
      "MemFree:         1024000 kB",
      "MemAvailable:    8192000 kB",
      "Buffers:           30000 kB",
      "Cached:           500000 kB",
      "SwapTotal:       2000000 kB",
      "SwapFree:         900000 kB",
    ].join("\n");
    assert.equal(parseProcMemAvailable(sample), 8192000 * 1024);
    assert.deepEqual(parseProcMemInfo(sample), {
      availableBytes: 8192000 * 1024,
      cachedBytes: 530000 * 1024,
      swapTotalBytes: 2000000 * 1024,
      swapUsedBytes: 1100000 * 1024,
    });
    assert.equal(parseProcMemAvailable("MemTotal: 1000 kB\n"), null);
    assert.equal(parseProcMemInfo("MemTotal: 1000 kB\n"), null);
  });

  it("parses macOS vm_stat output into Activity Monitor accounting", () => {
    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Anonymous pages:                        100000.",
      "Pages purgeable:                         10000.",
      "File-backed pages:                       50000.",
      "Pages wired down:                        30000.",
      "Pages occupied by compressor:            20000.",
    ].join("\n");
    assert.equal(parseVmStat(vmStat)?.pageSize, 16384);
    const mem = macMemoryFromVmStat(vmStat, 16 * 1024 ** 3);
    assert.deepEqual(mem, {
      totalBytes: 16 * 1024 ** 3,
      usedBytes: (90_000 + 30_000 + 20_000) * 16384,
      cachedBytes: (50_000 + 10_000) * 16384,
    });
  });

  it("filters virtual, boot/EFI, and read-only mounts and deduplicates by shortest mount point", () => {
    const mounts = [
      "tmpfs /run tmpfs rw 0 0",
      "/dev/vda1 /mnt/bind ext4 rw 0 0",
      "/dev/vda1 / ext4 rw 0 0",
      "/dev/vdc1 /var/lib/docker/overlay2 ext4 rw 0 0",
      "/dev/vdd1 /var/lib/containers/storage ext4 rw 0 0",
      "/dev/sda15 /boot/efi vfat rw 0 0",
      "/dev/sda2 /boot ext4 rw 0 0",
      "/dev/sda3 /efi vfat rw 0 0",
      "/dev/loop0 /snap/core squashfs ro 0 0",
      "tank/data /mnt/my\\040pool zfs rw 0 0",
      "nfs:/export /mnt/nfs nfs4 rw 0 0",
    ].join("\n");
    assert.deepEqual(parseLocalMounts(mounts, "linux"), [
      { device: "/dev/vda1", mount: "/", fsType: "ext4" },
      { device: "tank/data", mount: "/mnt/my pool", fsType: "zfs" },
    ]);
    assert.deepEqual(parseLocalMounts("", "darwin"), [{ device: "", mount: "/", fsType: "apfs" }]);
  });

  it("runs lazily on demand and cleans up cleanly on stop", async () => {
    const sampler = startSampler({ idlePauseMs: 50 });
    try {
      const stats = await sampler.read();
      assert.ok(stats.cpuCount >= 1);
      assert.ok(stats.memory.totalBytes > 0);
      assert.ok(stats.history.length >= 1);
      assert.ok(stats.role === "vps" || stats.role === "workstation");
    } finally {
      sampler.stop();
    }
  });

  it("detects VPS versus workstation role from platform and display environment", () => {
    assert.equal(detectHostRole("linux", {}), "vps");
    assert.equal(detectHostRole("linux", { WAYLAND_DISPLAY: "wayland-1" }), "workstation");
    assert.equal(detectHostRole("linux", { DISPLAY: ":0" }), "workstation");
    assert.equal(detectHostRole("darwin", {}), "workstation");
    assert.equal(detectHostRole("win32", {}), "workstation");
  });

  it("orders VPS hosts before local workstations and honors explicit host selection", () => {
    const noop = async () => null;
    const local: HostMonitorPeer = { serverId: "srv_local", label: "azade-thinkpad", role: "workstation", fetchStats: noop };
    const vps: HostMonitorPeer = { serverId: "srv_vps", label: "fc-agents", role: "vps", fetchStats: noop };
    const unknown: HostMonitorPeer = { serverId: "srv_mid", label: "mid-host", role: null, fetchStats: noop };

    assert.deepEqual(
      sortMonitorPeers([local, unknown, vps]).map((peer) => peer.serverId),
      ["srv_vps", "srv_mid", "srv_local"],
    );
    assert.equal(resolveMonitorPeer([local, vps], null)?.serverId, "srv_vps");
    assert.equal(resolveMonitorPeer([local, vps], parseActiveServerId("/h/srv_local/workspace/wks_1"))?.serverId, "srv_local");
    assert.equal(resolveMonitorPeer([local, vps], parseActiveServerId("/h/srv_vps/agent/agt_2"))?.serverId, "srv_vps");
    assert.equal(resolveMonitorPeer([local, vps], "srv_gone")?.serverId, "srv_vps");

    const registry = createHostMonitorRegistry();
    const offLocal = registry.register({ ...local, role: null });
    const offVps = registry.register({ ...vps, role: null });
    registry.setRole("srv_local", "workstation");
    registry.setRole("srv_vps", "vps");
    assert.deepEqual(
      registry.snapshot().map((peer) => peer.serverId),
      ["srv_vps", "srv_local"],
    );
    offVps();
    assert.deepEqual(
      registry.snapshot().map((peer) => peer.serverId),
      ["srv_local"],
    );
    offLocal();
    assert.deepEqual(registry.snapshot(), []);
  });
});
