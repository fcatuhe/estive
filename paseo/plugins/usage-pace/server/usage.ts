import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type listUsage, type readReport, usageEntries, usageEntry } from "../shared/usage.ts";

const run = promisify(execFile);

// INFO: fc 30oct26 the plugin SDK only exposes the legacy provider usage list, so we read the current reports through the documented `paseo usage --json` CLI
export async function listReports(
  { refresh, serverId }: RpcInput<typeof listUsage>,
  { paseo: api }: PluginHandlerContext,
): Promise<RpcOutput<typeof listUsage>> {
  const hostArgs = await hostCliArgs(serverId, api);
  const stdout = await paseo([...hostArgs, "usage", "--json", ...(refresh ? ["--refresh"] : [])]);
  return { entries: usageEntries.parse(JSON.parse(stdout)) };
}

export async function refreshReport(
  { id, serverId }: RpcInput<typeof readReport>,
  { paseo: api }: PluginHandlerContext,
): Promise<RpcOutput<typeof readReport>> {
  const hostArgs = await hostCliArgs(serverId, api);
  try {
    const stdout = await paseo([...hostArgs, "usage", "inspect", id, "--refresh", "--json"]);
    return { entry: usageEntry.parse(JSON.parse(stdout)) };
  } catch (error) {
    if (error instanceof CliError && error.code === "REPORT_NOT_FOUND") return { entry: null };
    throw error;
  }
}

async function hostCliArgs(serverId: string | undefined, api: PluginHandlerContext["paseo"]): Promise<string[]> {
  if (!serverId) return [];
  const directory = await api.hosts.list();
  if (directory.self.serverId === serverId) return [];
  const remote = directory.hosts.find((host) => host.serverId === serverId);
  if (!remote) throw new CliError("HOST_NOT_LINKED: Host is not linked to this daemon.", "HOST_NOT_LINKED");
  if (remote.status !== "online" || !remote.targetDescription) {
    throw new CliError(`Host ${remote.label ?? serverId} is offline.`, "HOST_OFFLINE");
  }
  return ["--host", remote.targetDescription];
}

class CliError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

async function paseo(args: string[]): Promise<string> {
  const cli = process.env.PASEO_CLI ?? "paseo";
  try {
    const { stdout } = await run(cli, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const reported = cliError(error);
    if (reported) throw new CliError(reported.message, reported.code);
    throw error;
  }
}

function cliError(error: unknown): { message: string; code?: string } | null {
  const stdout = error instanceof Error && "stdout" in error ? error.stdout : null;
  if (typeof stdout !== "string" || !stdout.trim().startsWith("{")) return null;
  const parsed: unknown = JSON.parse(stdout);
  const body = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "error") : null;
  const message = typeof body === "object" && body !== null ? Reflect.get(body, "message") : null;
  if (typeof message !== "string") return null;
  const code = Reflect.get(body, "code");
  return { message, code: typeof code === "string" ? code : undefined };
}
