import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  BitwardenVaultManager,
  type BwFolder,
  type BwItem,
  classifyBitwardenItem,
  resolveAirialBitwardenSecrets,
} from "../server/agent-airial/bitwarden.ts";
import { isExecutable } from "../server/agent-airial/airial.ts";
import { SshAgentManager } from "../server/agent-airial/ssh-agent.ts";
import { resolveRouteBotToken } from "../server/telegram-bridge/telegram-api.ts";
import { AIRIAL_PLACEHOLDER_TOKEN, airialSettingsSchema, resolveAirialSettings } from "../shared/agent-airial/settings.ts";

const FAKE_PEM =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAFAKEKEYCONTENTLINE1\nAAAAFAKEKEYCONTENTLINE2\n-----END OPENSSH PRIVATE KEY-----\n";

describe("agent-airial Bitwarden integration", () => {
  it("classifies SSH keys, GitHub PATs, generic HTTPS APIs, direct env vars, and unmapped items", () => {
    // 1. Native Bitwarden SSH Key item (type 5) with custom host/hostname/user fields
    const sshItem: BwItem = {
      id: "item-ssh-1",
      name: "HutNews Deploy Key",
      folderId: "folder-huttix",
      type: 5,
      sshKey: {
        privateKey: FAKE_PEM,
        publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePubKey hutnews@test",
      },
      fields: [
        { name: "host", value: "github-hutnews" },
        { name: "hostname", value: "github.com" },
        { name: "user", value: "git" },
      ],
    };
    const sshClassified = classifyBitwardenItem(sshItem);
    assert.equal(sshClassified.mode, "ssh");
    assert.equal(sshClassified.blind, true);
    assert.equal(sshClassified.sshHost?.host, "github-hutnews");
    assert.equal(sshClassified.sshHost?.hostName, "github.com");
    assert.equal(sshClassified.sshHost?.user, "git");
    assert.equal(sshClassified.sshHost?.key, "");
    assert.equal(sshClassified.sshHost?.privateKeyPem, FAKE_PEM);
    assert.match(sshClassified.summary, /Blind SSH.*git@github-hutnews/);

    // 2. Bitwarden SSH Key without custom fields parses user@host from item name
    const sshNamed: BwItem = {
      id: "item-ssh-2",
      name: "debian@141.94.246.168",
      type: 5,
      sshKey: { privateKey: FAKE_PEM },
    };
    const sshNamedClassified = classifyBitwardenItem(sshNamed);
    assert.equal(sshNamedClassified.mode, "ssh");
    assert.equal(sshNamedClassified.sshHost?.user, "debian");
    assert.equal(sshNamedClassified.sshHost?.host, "141.94.246.168");

    // 3. GitHub PAT login automatically expands blind GitHub preset + optional repos allowlist
    const ghItem: BwItem = {
      id: "item-gh-1",
      name: "GitHub Boris",
      folderId: "folder-huttix",
      type: 1,
      login: {
        username: "boris-en-mer",
        password: "ghp_super_secret_pat",
        uris: [{ uri: "https://github.com" }],
      },
      fields: [{ name: "repos", value: "boris-en-mer/hutmail, boris-en-mer/hutnews" }],
    };
    const ghClassified = classifyBitwardenItem(ghItem);
    assert.equal(ghClassified.mode, "github");
    assert.equal(ghClassified.blind, true);
    assert.deepEqual(ghClassified.placeholderEnvVars, { GH_TOKEN: AIRIAL_PLACEHOLDER_TOKEN });
    assert.equal(ghClassified.httpTargets?.length, 2);
    assert.deepEqual(ghClassified.httpTargets?.[0].hosts, ["api.github.com", "uploads.github.com"]);
    assert.equal(ghClassified.httpTargets?.[0].secretValue, "ghp_super_secret_pat");
    assert.ok(ghClassified.httpTargets?.[0].allowedPathPrefixes.includes("/repos/boris-en-mer/hutmail/"));

    // 4. Generic HTTPS API login with custom placeholder env var
    const apiItem: BwItem = {
      id: "item-api-1",
      name: "Stripe API",
      type: 1,
      login: {
        password: "sk_live_secret",
        uris: [{ uri: "https://api.stripe.com/v1" }],
      },
      fields: [{ name: "env", value: "STRIPE_API_KEY" }],
    };
    const apiClassified = classifyBitwardenItem(apiItem);
    assert.equal(apiClassified.mode, "http");
    assert.equal(apiClassified.blind, true);
    assert.deepEqual(apiClassified.httpTargets?.[0].hosts, ["api.stripe.com"]);
    assert.equal(apiClassified.httpTargets?.[0].prefix, "Bearer ");
    assert.deepEqual(apiClassified.placeholderEnvVars, { STRIPE_API_KEY: AIRIAL_PLACEHOLDER_TOKEN });

    // 5. Direct env var note (explicitly flagged non-blind)
    const envItem: BwItem = {
      id: "item-env-1",
      name: "Custom CLI Token",
      type: 2,
      notes: "raw_cli_secret_value",
      fields: [{ name: "env", value: "CUSTOM_CLI_TOKEN" }],
    };
    const envClassified = classifyBitwardenItem(envItem);
    assert.equal(envClassified.mode, "env");
    assert.equal(envClassified.blind, false);
    assert.deepEqual(envClassified.directEnvVars, { CUSTOM_CLI_TOKEN: "raw_cli_secret_value" });

    // 6. Plain note without URI, SSH key, or env field is safely unmapped
    const plainNote: BwItem = {
      id: "item-note-1",
      name: "WiFi Password",
      type: 2,
      notes: "hunter2",
    };
    assert.equal(classifyBitwardenItem(plainNote).mode, "unmapped");
  });

  it("resolves folder + individual item selections with deduplication and strict fail-closed isolation", () => {
    const items: BwItem[] = [
      {
        id: "huttix-gh",
        name: "GitHub Huttix",
        folderId: "f-huttix",
        type: 1,
        login: { password: "pat-huttix", uris: [{ uri: "https://github.com" }] },
      },
      {
        id: "huttix-ssh",
        name: "debian@141.94.246.168",
        folderId: "f-huttix",
        type: 5,
        sshKey: { privateKey: FAKE_PEM },
      },
      {
        id: "azade-only",
        name: "Stripe Azade",
        folderId: "f-azade",
        type: 1,
        login: { password: "sk-azade", uris: [{ uri: "https://api.stripe.com" }] },
      },
      {
        id: "shared-api",
        name: "Weather API",
        folderId: null,
        type: 1,
        login: { password: "wx-key", uris: [{ uri: "https://api.weather.example" }] },
      },
    ];

    // Huttix selects folder f-huttix + individual shared-api (plus duplicate huttix-gh):
    // folder selection must include non-SSH secrets (huttix-gh once, shared-api), NEVER azade-only,
    // and must NOT implicitly include SSH keys (huttix-ssh) unless explicitly selected in sshKeys.
    const huttixNoSsh = resolveAirialBitwardenSecrets(
      { sshKeys: [], folderIds: ["f-huttix"], itemIds: ["huttix-gh", "shared-api"] },
      items,
    );
    assert.deepEqual(huttixNoSsh.matchedItemIds, ["huttix-gh", "shared-api"]);
    assert.equal(huttixNoSsh.sshHosts.length, 0);
    assert.equal(huttixNoSsh.httpTargets.length, 3); // 2 GitHub + 1 Weather
    assert.equal(
      huttixNoSsh.httpTargets.some((t) => t.secretValue === "sk-azade"),
      false,
    );

    // Explicitly selecting huttix-ssh via sshKeys applies Airial-level host/hostName/user/port overrides.
    const huttixWithSsh = resolveAirialBitwardenSecrets(
      {
        sshKeys: [{ itemId: "huttix-ssh", host: "vps-alibi", hostName: "141.94.246.168", user: "debian", port: 2222 }],
        folderIds: ["f-huttix"],
        itemIds: ["shared-api"],
      },
      items,
    );
    assert.deepEqual(huttixWithSsh.matchedItemIds, ["huttix-ssh", "huttix-gh", "shared-api"]);
    assert.equal(huttixWithSsh.sshHosts.length, 1);
    assert.equal(huttixWithSsh.sshHosts[0]?.host, "vps-alibi");
    assert.equal(huttixWithSsh.sshHosts[0]?.hostName, "141.94.246.168");
    assert.equal(huttixWithSsh.sshHosts[0]?.user, "debian");
    assert.equal(huttixWithSsh.sshHosts[0]?.port, 2222);

    // Empty selection resolves nothing.
    const empty = resolveAirialBitwardenSecrets({ sshKeys: [], folderIds: [], itemIds: [] }, items);
    assert.deepEqual(empty.matchedItemIds, []);
  });

  it("lists sanitized Bitwarden catalog metadata without leaking secrets, supports unlock/sync/lock, and fails closed when locked", async () => {
    const folders: BwFolder[] = [
      { id: "f-huttix", name: "Huttix" },
      { id: "f-azade", name: "Azade" },
      { id: null, name: "No Folder" },
    ];
    const items: BwItem[] = [
      {
        id: "item-1",
        name: "GitHub Huttix",
        folderId: "f-huttix",
        type: 1,
        login: { username: "boris", password: "SUPER_SECRET_PASSWORD_DO_NOT_LEAK", uris: [{ uri: "https://github.com" }] },
      },
    ];
    const calls: Array<{ args: readonly string[]; session?: string; input?: string }> = [];

    const manager = new BitwardenVaultManager({
      hostEnv: {},
      resolveBwPath: () => "/usr/local/bin/bw",
      execBw: async (_bwPath, args, opts) => {
        calls.push({ args, session: opts.env.BW_SESSION, input: opts.input });
        if (args[0] === "unlock") {
          assert.ok(args.includes("--passwordenv") && args.includes("BW_UNLOCK_PASSWORD"));
          assert.equal(args.includes("correct-master"), false);
          if (opts.env.BW_UNLOCK_PASSWORD !== "correct-master") throw new Error("Invalid master password.");
          return "ram-session-token-123\n";
        }
        if (opts.env.BW_SESSION !== "ram-session-token-123") {
          throw new Error("Vault is locked.");
        }
        if (args[0] === "sync") return "Syncing complete.\n";
        if (args[0] === "list" && args[1] === "folders") return JSON.stringify(folders);
        if (args[0] === "list" && args[1] === "items") return JSON.stringify(items);
        throw new Error(`Unexpected bw args: ${args.join(" ")}`);
      },
    });

    // Locked initially: catalog reports locked and resolveRuleSecrets fails closed.
    const locked = await manager.getCatalog();
    assert.equal(locked.bwAvailable, true);
    assert.equal(locked.unlocked, false);
    assert.equal(locked.sessionSource, "none");
    await assert.rejects(
      () => manager.resolveRuleSecrets("airial-huttix", { sshKeys: [], folderIds: ["f-huttix"], itemIds: [] }),
      /Bitwarden is locked/,
    );
    await assert.rejects(
      () => manager.resolveRuleSecrets("airial-huttix", { sshKeys: [{ itemId: "item-ssh" }], folderIds: [], itemIds: [] }),
      /Bitwarden is locked/,
    );
    // Rule with no Bitwarden selection does not require unlock.
    const noBw = await manager.resolveRuleSecrets("airial-plain", { sshKeys: [], folderIds: [], itemIds: [] });
    assert.deepEqual(noBw.matchedItemIds, []);

    // Unlock in memory via stdin (never passed on argv).
    const unlocked = await manager.unlock("correct-master");
    assert.equal(unlocked.unlocked, true);
    assert.equal(unlocked.sessionSource, "memory");
    assert.deepEqual(
      unlocked.folders.map((f) => `${f.name}:${f.itemCount}`),
      ["Azade:0", "Huttix:1"],
    );
    assert.equal(unlocked.items.length, 1);
    assert.equal(unlocked.items[0].mode, "github");
    // Ensure zero secret leakage in serialized catalog output.
    const serialized = JSON.stringify(unlocked);
    assert.equal(serialized.includes("SUPER_SECRET_PASSWORD_DO_NOT_LEAK"), false);
    assert.equal(serialized.includes("ram-session-token-123"), false);

    // Resolving rule secrets succeeds using cached vault.
    const resolved = await manager.resolveRuleSecrets("airial-huttix", { sshKeys: [], folderIds: ["f-huttix"], itemIds: [] });
    assert.equal(resolved.httpTargets[0]?.secretValue, "SUPER_SECRET_PASSWORD_DO_NOT_LEAK");

    // Sync runs `bw sync` and reloads.
    const synced = await manager.sync();
    assert.equal(synced.unlocked, true);
    assert.ok(calls.some((c) => c.args[0] === "sync" && c.session === "ram-session-token-123"));

    // Lock wipes RAM session.
    const relocked = manager.lock();
    assert.equal(relocked.unlocked, false);

    // Schema parses bitwarden selection and config cleanly.
    const parsed = resolveAirialSettings(
      airialSettingsSchema.parse({
        bitwarden: { bwPath: "/usr/local/bin/bw", sessionFile: "~/.config/estive/bw-session" },
        rules: [
          {
            id: "airial-huttix",
            match: { cwdPrefixes: ["~/airial/huttix"] },
            bitwarden: {
              sshKeys: [{ itemId: "item-ssh", host: "github.com", user: "git" }, { itemId: "item-ssh" }],
              folderIds: ["f-huttix", "f-huttix"],
              itemIds: ["item-1"],
            },
          },
        ],
      }),
    );
    assert.equal(parsed.bitwarden.bwPath, "/usr/local/bin/bw");
    assert.deepEqual(parsed.rules[0].bitwarden, {
      sshKeys: [{ itemId: "item-ssh", host: "github.com", user: "git" }],
      folderIds: ["f-huttix"],
      itemIds: ["item-1"],
    });
  });

  it("loads an in-memory Bitwarden SSH key into an isolated ssh-agent via stdin without writing the private key to disk", {
    skip: !isExecutable("/usr/bin/ssh-agent") || !isExecutable("/usr/bin/ssh-add") || !isExecutable("/usr/bin/ssh-keygen"),
  }, async () => {
    const tempBase = mkdtempSync(join(tmpdir(), "estive-bw-ssh-"));
    const keyGenDir = join(tempBase, "gen");
    const runtimeDir = join(tempBase, "rt");
    mkdirSync(keyGenDir, { recursive: true });
    const manager = new SshAgentManager(runtimeDir, tempBase);

    try {
      const tmpKeyPath = join(keyGenDir, "id_ed25519");
      execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", tmpKeyPath, "-C", "bw-mem-test"], { stdio: "ignore" });
      const pem = readFileSync(tmpKeyPath, "utf8");
      const expectedPub = readFileSync(`${tmpKeyPath}.pub`, "utf8").trim();
      rmSync(keyGenDir, { recursive: true, force: true });

      const mount = await manager.ensureMount(
        "airial-bw-ssh",
        [
          {
            host: "github-hutnews",
            hostName: "github.com",
            user: "git",
            key: "",
            privateKeyPem: pem,
            keyLabel: "bw-test-key",
          },
        ],
        join(tempBase, "airial"),
        "/tmp/airial-ssh",
      );

      assert.ok(mount.airialAuthSock);
      const pubFile = join(mount.hostDir, "pub", "bw-test-key.pub");
      assert.equal(existsSync(pubFile), true);
      const mountedPub = readFileSync(pubFile, "utf8").trim();
      assert.ok(mountedPub.startsWith(expectedPub.split(" ").slice(0, 2).join(" ")));

      // Read-only proxy exposes the loaded key via ssh-add -L (async so the in-process proxy event loop runs).
      const { stdout: listed } = await execFileAsync("ssh-add", ["-L"], {
        encoding: "utf8",
        env: { ...process.env, SSH_AUTH_SOCK: join(mount.hostDir, "sock", "agent.sock") },
      });
      assert.ok(listed.includes(expectedPub.split(" ")[1]));

      // Ensure no file in mount.hostDir contains the private key PEM.
      const sshConfig = readFileSync(join(mount.hostDir, "ssh_config"), "utf8");
      assert.match(sshConfig, /Host github-hutnews/);
      assert.equal(sshConfig.includes("PRIVATE KEY"), false);
    } finally {
      manager.stopAll();
      rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it("auto-unlocks Bitwarden from BW_PASSWORD_CMD or bitwarden.passwordCommand and stays locked after explicit lock()", async () => {
    const folders: BwFolder[] = [{ id: "f-azade", name: "Azade" }];
    const items: BwItem[] = [
      {
        id: "item-az",
        name: "GitHub Azade",
        folderId: "f-azade",
        type: 1,
        login: { password: "pat_secret_value", uris: [{ uri: "https://github.com" }] },
      },
    ];

    // 1. Auto-unlock via BW_PASSWORD_CMD environment variable (shell string)
    let unlockCount = 0;
    const seenCommands: Array<string | readonly string[]> = [];
    const mgrFromEnv = new BitwardenVaultManager({
      hostEnv: { BW_PASSWORD_CMD: "my-secret-helper get bw-master" },
      resolveBwPath: () => "/usr/local/bin/bw",
      runPasswordCommand: async (command) => {
        seenCommands.push(command);
        return "MASTER_PW_FROM_ENV_CMD";
      },
      execBw: async (_bwPath, args, opts) => {
        if (args[0] === "unlock") {
          unlockCount += 1;
          assert.ok(args.includes("--passwordenv") && args.includes("BW_UNLOCK_PASSWORD"));
          assert.equal(opts.env.BW_UNLOCK_PASSWORD, "MASTER_PW_FROM_ENV_CMD");
          return "session-from-env-cmd\n";
        }
        assert.equal(opts.env.BW_SESSION, "session-from-env-cmd");
        if (args[0] === "sync") return "ok";
        if (args[0] === "list" && args[1] === "folders") return JSON.stringify(folders);
        if (args[0] === "list" && args[1] === "items") return JSON.stringify(items);
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      },
    });

    const [c1, c2] = await Promise.all([mgrFromEnv.getCatalog(), mgrFromEnv.getCatalog()]);
    assert.equal(c1.unlocked, true);
    assert.equal(c1.sessionSource, "command");
    assert.equal(c2.unlocked, true);
    assert.equal(unlockCount, 1); // single-flight coalesced
    assert.deepEqual(seenCommands, ["my-secret-helper get bw-master"]);
    assert.equal(JSON.stringify(c1).includes("MASTER_PW_FROM_ENV_CMD"), false);
    assert.equal(JSON.stringify(c1).includes("session-from-env-cmd"), false);

    // Explicit lock() stays locked until sync() or unlock() is invoked.
    const locked = mgrFromEnv.lock();
    assert.equal(locked.unlocked, false);
    const stillLocked = await mgrFromEnv.getCatalog();
    assert.equal(stillLocked.unlocked, false);

    // sync() clears explicit lock and re-unlocks via passwordCommand.
    const resynced = await mgrFromEnv.sync();
    assert.equal(resynced.unlocked, true);
    assert.equal(resynced.sessionSource, "command");
    assert.equal(unlockCount, 2);

    // 2. Explicit bitwarden.passwordCommand argv array in airial.json overrides env.
    const argvSeen: Array<string | readonly string[]> = [];
    const mgrFromConfig = new BitwardenVaultManager({
      hostEnv: { BW_PASSWORD_CMD: "ignored-fallback" },
      resolveBwPath: () => "/usr/local/bin/bw",
      runPasswordCommand: async (command) => {
        argvSeen.push(command);
        return "MASTER_PW_FROM_ARGV";
      },
      execBw: async (_bwPath, args, opts) => {
        if (args[0] === "unlock") {
          assert.ok(args.includes("--passwordenv") && args.includes("BW_UNLOCK_PASSWORD"));
          assert.equal(opts.env.BW_UNLOCK_PASSWORD, "MASTER_PW_FROM_ARGV");
          return "session-from-argv\n";
        }
        assert.equal(opts.env.BW_SESSION, "session-from-argv");
        if (args[0] === "list" && args[1] === "folders") return JSON.stringify(folders);
        if (args[0] === "list" && args[1] === "items") return JSON.stringify(items);
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      },
    });
    mgrFromConfig.configure({
      bwPath: "bw",
      passwordCommand: ["security", "find-generic-password", "-w", "-s", "bw-master"],
    });

    const resolved = await mgrFromConfig.resolveRuleSecrets("airial-azade", { sshKeys: [], folderIds: ["f-azade"], itemIds: [] });
    assert.deepEqual(argvSeen, [["security", "find-generic-password", "-w", "-s", "bw-master"]]);
    assert.equal(resolved.httpTargets[0]?.secretValue, "pat_secret_value");
  });

  it("auto-unlocks Bitwarden from $CREDENTIALS_DIRECTORY/bw-master or bitwarden.passwordFile via --passwordfile and resolves single secrets for Telegram", async () => {
    const tempBase = mkdtempSync(join(tmpdir(), "estive-bw-cred-"));
    const credDir = join(tempBase, "creds");
    mkdirSync(credDir, { recursive: true });
    const credFile = join(credDir, "bw-master");
    writeFileSync(credFile, "SUPER_MASTER_FROM_SYSTEMD_CREDS\n", { mode: 0o600 });

    const folders: BwFolder[] = [{ id: "f-azade", name: "Azade" }];
    const items: BwItem[] = [
      {
        id: "item-tg-azade",
        name: "Azade Telegram Bot",
        folderId: "f-azade",
        type: 2,
        notes: "123456:ABCDEF_BOT_TOKEN",
      },
      {
        id: "item-tg-huttix",
        name: "Huttix Telegram Bot",
        folderId: "f-azade",
        type: 1,
        login: { password: "789012:ZYXWVU_HUTTIX_TOKEN" },
      },
    ];

    try {
      let unlockCalls = 0;
      const seenUnlockArgs: string[][] = [];
      const mgr = new BitwardenVaultManager({
        hostEnv: { CREDENTIALS_DIRECTORY: credDir },
        resolveBwPath: () => "/usr/local/bin/bw",
        execBw: async (_bwPath, args, opts) => {
          if (args[0] === "unlock") {
            unlockCalls += 1;
            seenUnlockArgs.push([...args]);
            return "session-from-cred-file\n";
          }
          assert.equal(opts.env.BW_SESSION, "session-from-cred-file");
          if (args[0] === "sync") return "ok";
          if (args[0] === "list" && args[1] === "folders") return JSON.stringify(folders);
          if (args[0] === "list" && args[1] === "items") return JSON.stringify(items);
          throw new Error(`Unexpected args: ${args.join(" ")}`);
        },
      });

      const catalog = await mgr.getCatalog();
      assert.equal(catalog.unlocked, true);
      assert.equal(catalog.sessionSource, "credential");
      assert.equal(unlockCalls, 1);
      assert.deepEqual(seenUnlockArgs[0], ["unlock", "--raw", "--nointeraction", "--passwordfile", credFile]);

      // Resolve Telegram bot tokens by Bitwarden item ID or exact name
      const byId = await resolveRouteBotToken(
        { id: "azade", chatId: "123", workspaceCwd: "/tmp", provider: "claude", botTokenBitwardenItem: "item-tg-azade" },
        { resolveBitwardenSecret: (ref) => mgr.resolveSecretValue(ref) },
      );
      assert.equal(byId, "123456:ABCDEF_BOT_TOKEN");

      const byName = await resolveRouteBotToken(
        { id: "huttix", chatId: "456", workspaceCwd: "/tmp", provider: "claude", botTokenBitwardenItem: "huttix telegram bot" },
        { resolveBitwardenSecret: (ref) => mgr.resolveSecretValue(ref) },
      );
      assert.equal(byName, "789012:ZYXWVU_HUTTIX_TOKEN");

      // Explicit bitwarden.passwordFile overrides CREDENTIALS_DIRECTORY
      const explicitFile = join(tempBase, "custom-pw");
      writeFileSync(explicitFile, "EXPLICIT_FILE_PW\n", { mode: 0o600 });
      mgr.configure({ bwPath: "bw", passwordFile: explicitFile });
      const synced = await mgr.sync();
      assert.equal(synced.unlocked, true);
      assert.equal(synced.sessionSource, "credential");
      assert.deepEqual(seenUnlockArgs[1], ["unlock", "--raw", "--nointeraction", "--passwordfile", explicitFile]);
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });
});
