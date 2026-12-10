import type { PluginServerContext } from "@getpaseo/plugin/server";
import { hostMonitorStatsRpc } from "../../shared/host-monitor/stats.ts";
import { startSampler } from "./sampler.ts";

export function registerHostMonitorServer(server: PluginServerContext): () => () => void {
  let sampler: ReturnType<typeof startSampler> | null = null;

  server.handle(hostMonitorStatsRpc, async () => {
    if (!sampler) return null;
    return sampler.read();
  });

  return () => {
    sampler ??= startSampler();
    return () => {
      sampler?.stop();
      sampler = null;
    };
  };
}
