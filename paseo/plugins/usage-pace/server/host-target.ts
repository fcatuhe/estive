/**
 * Pure helpers for reaching a host through the `paseo` CLI. Kept free of runtime imports so tests
 * can load them without the daemon.
 */

export class CliError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

/**
 * Plugin RPC errors reach the app as `Request failed: <message>`, without the error code, so host
 * routing errors carry their code in the message for the client to fall back to its own connection.
 */
export function hostRouteError(code: `HOST_${string}`, message: string): CliError {
  return new CliError(`${code}: ${message}`, code);
}

interface HostDirectory {
  self: { serverId: string };
  hosts: ReadonlyArray<{ serverId: string | null; label: string | null; status: string; targetDescription: string }>;
}

/**
 * `targetDescription` is display text with credentials stripped: relay hosts read
 * `relay://<endpoint>/<serverId>` without the pairing key and SSH hosts read
 * `ssh://host:port (daemon port N)`, neither of which the CLI can dial.
 */
export function isDialableTarget(description: string): boolean {
  const target = description.trim();
  if (!target) return false;
  if (/^relay:\/\//i.test(target) || target.includes("#")) return false;
  return !/\s/.test(target);
}

/** The root CLI args that select `serverId`, or a `HOST_*` error when the daemon cannot reach it. */
export function cliHostArgs(directory: HostDirectory, serverId: string | undefined): string[] {
  if (!serverId || directory.self.serverId === serverId) return [];
  const remote = directory.hosts.find((host) => host.serverId === serverId);
  if (!remote) throw hostRouteError("HOST_NOT_LINKED", "Host is not linked to this daemon.");
  const label = remote.label ?? serverId;
  if (remote.status !== "online" || !remote.targetDescription) throw hostRouteError("HOST_OFFLINE", `Host ${label} is offline.`);
  if (!isDialableTarget(remote.targetDescription)) {
    throw hostRouteError("HOST_UNREACHABLE", `Host ${label} is not reachable from the daemon's CLI.`);
  }
  return ["--host", remote.targetDescription];
}

/**
 * A CLI failure on a peer host. The daemon only knows the peer's credential-free description, so
 * connection, auth and version failures there become `HOST_UNREACHABLE` for the client to retry over
 * its own connection. A missing report stays a missing report.
 */
export function remoteCliError(error: unknown, hostArgs: readonly string[]): unknown {
  if (hostArgs.length === 0) return error;
  if (error instanceof CliError && error.code === "REPORT_NOT_FOUND") return error;
  if (error instanceof CliError && error.code?.startsWith("HOST_")) return error;
  const detail = error instanceof Error ? error.message : String(error);
  const code = error instanceof CliError && error.code ? ` (${error.code})` : "";
  return hostRouteError("HOST_UNREACHABLE", `${detail}${code}`);
}

/** `paseo usage inspect` args. `--` keeps a report ID that starts with `-` from reading as an option. */
export function inspectArgs(hostArgs: readonly string[], id: string): string[] {
  return [...hostArgs, "usage", "inspect", "--refresh", "--json", "--", id];
}

/** The `{ error: { message, code } }` body the CLI prints with `--json`, or null for anything else. */
export function parseCliError(stdout: unknown): { message: string; code?: string } | null {
  if (typeof stdout !== "string" || !stdout.trim().startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const body = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "error") : null;
  if (typeof body !== "object" || body === null) return null;
  const message = Reflect.get(body, "message");
  if (typeof message !== "string") return null;
  const code = Reflect.get(body, "code");
  return { message, code: typeof code === "string" ? code : undefined };
}
