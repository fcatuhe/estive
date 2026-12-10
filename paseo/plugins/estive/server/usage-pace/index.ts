import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listUsage, readReport } from "../../shared/usage-pace/usage.ts";
import { closeUsageLocalConnection, listReports, refreshReport } from "./usage.ts";

export interface UsagePaceServerHandle {
  start: () => () => void;
  shutdown: () => Promise<void>;
}

export function registerUsagePaceServer(server: PluginServerContext): UsagePaceServerHandle {
  let enabled = false;

  server.handle(listUsage, async (input, ctx) => {
    if (!enabled) return { entries: [] };
    return listReports(input, ctx);
  });

  server.handle(readReport, async (input, ctx) => {
    if (!enabled) return { entry: null };
    return refreshReport(input, ctx);
  });

  return {
    start() {
      enabled = true;
      return () => {
        enabled = false;
        void closeUsageLocalConnection();
      };
    },
    async shutdown() {
      enabled = false;
      await closeUsageLocalConnection();
    },
  };
}
