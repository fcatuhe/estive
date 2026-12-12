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
    // must get huttix-gh (once), huttix-ssh, shared-api, and NEVER azade-only.
    const huttix = resolveAirialBitwardenSecrets(
      { folderIds: ["f-huttix"], itemIds: ["huttix-gh", "shared-api"] },
      items,
    );
    assert.deepEqual(huttix.matchedItemIds, ["huttix-gh", "huttix-ssh", "shared-api"]);
    assert.equal(huttix.sshHosts.length, 1);
    assert.equal(huttix.httpTargets.length, 3); // 2 GitHub + 1 Weather
    assert.equal(
      huttix.httpTargets.some((t) => t.secretValue === "sk-azade"),
      false,
    );

    // Empty selection resolves nothing.
    const empty = resolveAirialBitwardenSecrets({ folderIds: [], itemIds: [] }, items);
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
          if (opts.input?.trim() !== "correct-master") throw new Error("Invalid master password.");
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
      () => manager.resolveRuleSecrets("airial-huttix", { folderIds: ["f-huttix"], itemIds: [] }),
      /Bitwarden is locked/,
    );
    // Rule with no Bitwarden selection does not require unlock.
    const noBw = await manager.resolveRuleSecrets("airial-plain", { folderIds: [], itemIds: [] });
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
    const resolved = await manager.resolveRuleSecrets("airial-huttix", { folderIds: ["f-huttix"], itemIds: [] });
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
        bitwarden: { bwPath: "/usr/local/bin/bw", sessionFile: "~/.paseo/secrets/bw-session" },
        rules: [
          {
            id: "airial-huttix",
            match: { cwdPrefixes: ["~/airial/huttix"] },
            bitwarden: { folderIds: ["f-huttix", "f-huttix"], itemIds: ["item-1"] },
          },
        ],
      }),
    );
    assert.equal(parsed.bitwarden.bwPath, "/usr/local/bin/bw");
    assert.deepEqual(parsed.rules[0].bitwarden, { folderIds: ["f-huttix"], itemIds: ["item-1"] });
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

  it("auto-unlocks Bitwarden from $CREDENTIALS_DIRECTORY or systemd-creds encrypted file and stays locked after explicit lock()", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "estive-bw-cred-"));
    const credDir = join(tempHome, "creds-dir");
    const secretsDir = join(tempHome, ".paseo", "secrets");
    mkdirSync(credDir, { recursive: true });
    mkdirSync(secretsDir, { recursive: true });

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

    try {
      // 1. Auto-unlock via $CREDENTIALS_DIRECTORY/bw-master (LoadCredentialEncrypted)
      writeFileSync(join(credDir, "bw-master"), "SEALED_MASTER_PW_DIR\n", { mode: 0o600 });
      let unlockCount = 0;
      const mgrFromDir = new BitwardenVaultManager({
        homeDir: tempHome,
        hostEnv: { CREDENTIALS_DIRECTORY: credDir },
        resolveBwPath: () => "/usr/local/bin/bw",
        execBw: async (_bwPath, args, opts) => {
          if (args[0] === "unlock") {
            unlockCount += 1;
            assert.equal(opts.input?.trim(), "SEALED_MASTER_PW_DIR");
            return "session-from-cred-dir\n";
          }
          assert.equal(opts.env.BW_SESSION, "session-from-cred-dir");
          if (args[0] === "sync") return "ok";
          if (args[0] === "list" && args[1] === "folders") return JSON.stringify(folders);
          if (args[0] === "list" && args[1] === "items") return JSON.stringify(items);
          throw new Error(`Unexpected args: ${args.join(" ")}`);
        },
      });

      const [c1, c2] = await Promise.all([mgrFromDir.getCatalog(), mgrFromDir.getCatalog()]);
      assert.equal(c1.unlocked, true);
      assert.equal(c1.sessionSource, "systemd-creds");
      assert.equal(c2.unlocked, true);
      assert.equal(unlockCount, 1); // single-flight coalesced
      assert.equal(JSON.stringify(c1).includes("SEALED_MASTER_PW_DIR"), false);
      assert.equal(JSON.stringify(c1).includes("session-from-cred-dir"), false);

      // Explicit lock() stays locked until sync() or unlock() is invoked.
      const locked = mgrFromDir.lock();
      assert.equal(locked.unlocked, false);
      const stillLocked = await mgrFromDir.getCatalog();
      assert.equal(stillLocked.unlocked, false);

      // sync() clears explicit lock and re-unlocks from systemd-creds.
      const resynced = await mgrFromDir.sync();
      assert.equal(resynced.unlocked, true);
      assert.equal(resynced.sessionSource, "systemd-creds");
      assert.equal(unlockCount, 2);

      // 2. Fallback to `systemd-creds decrypt --user` on ~/.paseo/secrets/bw-master.cred when CREDENTIALS_DIRECTORY is absent.
      const credFile = join(secretsDir, "bw-master.cred");
      writeFileSync(credFile, "ENCRYPTED_BLOB", { mode: 0o600 });
      const decryptedPaths: Array<{ path: string; name: string }> = [];
      const mgrFromFile = new BitwardenVaultManager({
        homeDir: tempHome,
        hostEnv: {},
        resolveBwPath: () => "/usr/local/bin/bw",
        decryptSystemdCred: async (path, name) => {
          decryptedPaths.push({ path, name });
          return "SEALED_MASTER_PW_FILE";
        },
        execBw: async (_bwPath, args, opts) => {
          if (args[0] === "unlock") {
            assert.equal(opts.input?.trim(), "SEALED_MASTER_PW_FILE");
            return "session-from-cred-file\n";
          }
          assert.equal(opts.env.BW_SESSION, "session-from-cred-file");
          if (args[0] === "list" && args[1] === "folders") return JSON.stringify(folders);
          if (args[0] === "list" && args[1] === "items") return JSON.stringify(items);
          throw new Error(`Unexpected args: ${args.join(" ")}`);
        },
      });

      const resolved = await mgrFromFile.resolveRuleSecrets("airial-azade", { folderIds: ["f-azade"], itemIds: [] });
      assert.deepEqual(decryptedPaths, [{ path: credFile, name: "bw-master" }]);
      assert.equal(resolved.httpTargets[0]?.secretValue, "pat_secret_value");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
