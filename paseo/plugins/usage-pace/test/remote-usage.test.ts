import assert from "node:assert/strict";
import { test } from "node:test";
import { isHostRouteError, resolveUsageSetting } from "../client/model.ts";
import { CliError, cliHostArgs, inspectArgs, isDialableTarget, parseCliError, remoteCliError } from "../server/host-target.ts";

function directory(targetDescription: string, status = "online") {
  return {
    self: { serverId: "self" },
    hosts: [{ serverId: "peer", label: "Peer", status, targetDescription }],
  };
}

function hostError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  assert.fail("expected an error");
}

test("the daemon's own host and no host need no --host", () => {
  assert.deepEqual(cliHostArgs(directory("tcp://10.0.0.2:6767"), undefined), []);
  assert.deepEqual(cliHostArgs(directory("tcp://10.0.0.2:6767"), "self"), []);
});

test("a dialable peer passes its target to --host", () => {
  assert.deepEqual(cliHostArgs(directory("tcp://10.0.0.2:6767"), "peer"), ["--host", "tcp://10.0.0.2:6767"]);
  assert.deepEqual(cliHostArgs(directory("wss://box.example:443"), "peer"), ["--host", "wss://box.example:443"]);
});

test("relay and SSH descriptions are not dialed and fall back to the client", () => {
  assert.equal(isDialableTarget("relay://relay.paseo.sh:443/srv_123"), false);
  assert.equal(isDialableTarget("ssh://box:22 (daemon port 6767)"), false);
  assert.equal(isDialableTarget(""), false);
  assert.equal(isDialableTarget("tcp://10.0.0.2:6767"), true);
  for (const target of ["relay://relay.paseo.sh:443/srv_123", "ssh://box:22 (daemon port 6767)"]) {
    const error = hostError(() => cliHostArgs(directory(target), "peer"));
    assert.match(error.message, /^HOST_UNREACHABLE: /);
    assert.equal(isHostRouteError(error), true);
  }
});

test("unlinked and offline peers raise HOST_* errors in the message", () => {
  const unlinked = hostError(() => cliHostArgs(directory("tcp://10.0.0.2:6767"), "other"));
  assert.match(unlinked.message, /^HOST_NOT_LINKED: /);
  const offline = hostError(() => cliHostArgs(directory("tcp://10.0.0.2:6767", "offline"), "peer"));
  assert.match(offline.message, /^HOST_OFFLINE: /);
  assert.equal(isHostRouteError(new Error(`Request failed: ${offline.message}`)), true);
});

test("CLI failures on a peer become HOST_UNREACHABLE, except a missing report", () => {
  const hostArgs = ["--host", "tcp://10.0.0.2:6767"];
  const invalid = remoteCliError(new CliError("Cannot connect to daemon at <invalid endpoint>", "invalid_connection"), hostArgs);
  assert.ok(invalid instanceof CliError);
  assert.equal(invalid.code, "HOST_UNREACHABLE");
  assert.match(invalid.message, /invalid_connection/);
  assert.equal(isHostRouteError(invalid), true);

  const missing = new CliError("Unknown usage report: x", "REPORT_NOT_FOUND");
  assert.equal(remoteCliError(missing, hostArgs), missing);

  const local = new CliError("Usage is off on this host.", undefined);
  assert.equal(remoteCliError(local, []), local);
  assert.equal(isHostRouteError(local), false);
});

test("an invalid_connection message falls back even without a HOST_ code", () => {
  assert.equal(isHostRouteError(new Error("Request failed: invalid_connection")), true);
  assert.equal(isHostRouteError(new Error("Request failed: Usage is off on this host.")), false);
  assert.equal(isHostRouteError(new Error("GHOST_TOWN")), false);
});

test("inspect separates the report ID from options", () => {
  assert.deepEqual(inspectArgs([], "-odd:id"), ["usage", "inspect", "--refresh", "--json", "--", "-odd:id"]);
  assert.deepEqual(inspectArgs(["--host", "tcp://h:1"], "claude:a"), [
    "--host",
    "tcp://h:1",
    "usage",
    "inspect",
    "--refresh",
    "--json",
    "--",
    "claude:a",
  ]);
});

test("CLI error bodies parse, and malformed output is ignored", () => {
  assert.deepEqual(parseCliError('{"error":{"code":"REPORT_NOT_FOUND","message":"Unknown"}}'), {
    message: "Unknown",
    code: "REPORT_NOT_FOUND",
  });
  assert.deepEqual(parseCliError('{"error":{"message":"No code"}}'), { message: "No code", code: undefined });
  assert.equal(parseCliError("{ not json"), null);
  assert.equal(parseCliError('{"error":"flat"}'), null);
  assert.equal(parseCliError("plain text"), null);
  assert.equal(parseCliError(undefined), null);
});

test("the usage setting is read from its data, so a failed refetch keeps it", () => {
  assert.deepEqual(resolveUsageSetting({ data: undefined, isError: false }), { enabled: true, ready: false });
  assert.deepEqual(resolveUsageSetting({ data: true, isError: false }), { enabled: true, ready: true });
  assert.deepEqual(resolveUsageSetting({ data: true, isError: true }), { enabled: true, ready: true });
  assert.deepEqual(resolveUsageSetting({ data: false, isError: true }), { enabled: false, ready: true });
  assert.deepEqual(resolveUsageSetting({ data: undefined, isError: true }), { enabled: true, ready: true });
});
