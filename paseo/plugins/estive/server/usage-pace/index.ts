import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listReports, refreshReport } from "./usage.ts";
import { listUsage, readReport } from "../../shared/usage-pace/usage.ts";

export default function contribute(server: PluginServerContext) {
  server.handle(listUsage, listReports);
  server.handle(readReport, refreshReport);
  return () => {};
}
