import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAgentPolicyServer } from "../server/agent-policy/index.ts";
import {
  GIT_POLICY,
  RAILS_POLICY,
  WRITING_POLICY,
  buildBylinePolicy,
  GEMINI_POLICY_PRECEDENCE,
  wrapPoliciesForGemini,
  hasGitRepository,
  hasRailsApplication,
  resolveActivePolicies,
} from "../server/agent-policy/policies.ts";
import {
  AGENT_POLICY_ITEMS,
  type AgentPolicySettings,
  DEFAULT_AGENT_POLICY_SETTINGS,
  agentPolicySettingsSchema,
  formatBylineFormats,
  validateBylineConfig,
} from "../shared/agent-policy/settings.ts";
import { AUTO_TAB_NAME_HELPER_KEY } from "../shared/auto-tab-name/index.ts";

function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "estive-policy-test-"));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("agent-policy settings default to writing, git, and rails on, byline off", () => {
  assert.deepEqual(agentPolicySettingsSchema.parse({}), {
    writing: true,
    git: true,
    rails: true,
    byline: false,
    bylineConfig: {
      agent: "",
      human: "",
      emoji: "",
      url: "",
    },
  });
  assert.deepEqual(
    AGENT_POLICY_ITEMS.map((item) => item.key),
    ["writing", "git", "rails", "byline"],
  );
});

test("byline validation and formatting cover plain, emoji, and https URL variants", () => {
  assert.match(validateBylineConfig({ agent: "", human: "Francois", emoji: "", url: "" }) ?? "", /Agent and Human/);
  assert.match(validateBylineConfig({ agent: "Azade", human: "", emoji: "", url: "" }) ?? "", /Agent and Human/);
  assert.match(validateBylineConfig({ agent: "Azade", human: "Francois", emoji: "", url: "http://azade.dev" }) ?? "", /https:\/\//);
  assert.equal(formatBylineFormats({ agent: "Azade", human: "", emoji: "", url: "" }), null);

  const formats = formatBylineFormats({
    agent: "Azade",
    human: "Francois",
    emoji: "🐐",
    url: "https://azade.dev",
  });
  assert.deepEqual(formats, {
    Slack: "_🐐 <https://azade.dev|Azade> writing for Francois._",
    Markdown: "_🐐 [Azade](https://azade.dev) writing for Francois._",
    "HTML mail": '<i>🐐 <a href="https://azade.dev">Azade</a> writing for Francois.</i>',
    "plain text": "🐐 Azade writing for Francois.",
  });

  const policy = buildBylinePolicy({
    agent: "Azade",
    human: "Francois",
    emoji: "",
    url: "",
  });
  assert.ok(policy?.includes("`_Azade writing for Francois._` in Slack"));
  assert.ok(policy?.includes("`Azade writing for Francois.` in plain text"));
});

test("marker detection finds git repositories, worktrees, root Rails apps, and monorepo Rails apps", async () => {
  await withTempDir((dir) => {
    const plain = join(dir, "plain");
    mkdirSync(plain, { recursive: true });
    assert.equal(hasGitRepository(plain), false);
    assert.equal(hasRailsApplication(plain), false);

    // Worktree-style .git file and nested subdirectory.
    const worktree = join(dir, "wt");
    const nested = join(worktree, "src", "lib");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /tmp/fake\n");
    assert.equal(hasGitRepository(worktree), true);
    assert.equal(hasGitRepository(nested), true);
    assert.equal(hasRailsApplication(nested), false);

    // Monorepo with Rails app one level down (like skyblip/server) probed from sibling dir.
    const mono = join(dir, "mono");
    const serverConfig = join(mono, "server", "config");
    const firmware = join(mono, "firmware");
    mkdirSync(join(mono, ".git"), { recursive: true });
    mkdirSync(serverConfig, { recursive: true });
    mkdirSync(firmware, { recursive: true });
    writeFileSync(join(serverConfig, "application.rb"), "");
    assert.equal(hasRailsApplication(mono), true);
    assert.equal(hasRailsApplication(firmware), true);

    // node_modules and hidden directories under git root do not trigger Rails.
    const jsRepo = join(dir, "js-repo");
    mkdirSync(join(jsRepo, ".git"), { recursive: true });
    mkdirSync(join(jsRepo, "node_modules", "config"), { recursive: true });
    mkdirSync(join(jsRepo, ".hidden", "config"), { recursive: true });
    writeFileSync(join(jsRepo, "node_modules", "config", "application.rb"), "");
    writeFileSync(join(jsRepo, ".hidden", "config", "application.rb"), "");
    assert.equal(hasRailsApplication(jsRepo), false);
  });
});

test("resolveActivePolicies filters by enabled toggles, repo markers, and valid byline config", async () => {
  await withTempDir((dir) => {
    const railsRepo = join(dir, "app");
    mkdirSync(join(railsRepo, ".git"), { recursive: true });
    mkdirSync(join(railsRepo, "config"), { recursive: true });
    writeFileSync(join(railsRepo, "config", "application.rb"), "");

    assert.deepEqual(resolveActivePolicies(DEFAULT_AGENT_POLICY_SETTINGS, railsRepo), [WRITING_POLICY, GIT_POLICY, RAILS_POLICY]);

    const withInvalidByline: AgentPolicySettings = {
      ...DEFAULT_AGENT_POLICY_SETTINGS,
      git: false,
      byline: true,
    };
    assert.deepEqual(resolveActivePolicies(withInvalidByline, railsRepo), [WRITING_POLICY, RAILS_POLICY]);

    const withValidByline: AgentPolicySettings = {
      writing: false,
      git: false,
      rails: false,
      byline: true,
      bylineConfig: { agent: "Azade", human: "Francois", emoji: "🐐", url: "https://azade.dev" },
    };
    const blocks = resolveActivePolicies(withValidByline, railsRepo);
    assert.equal(blocks.length, 1);
    assert.ok(blocks[0]?.startsWith("# Byline policy"));
  });
});

type OpenHook = (payload: { request: Record<string, unknown> }) => Promise<Record<string, unknown> | undefined>;

function createFakeServer(initial: AgentPolicySettings) {
  let current = initial;
  let openHook: OpenHook | null = null;
  let hookRemoved = false;
  const listeners = new Set<(state: { status: "ready"; values: AgentPolicySettings }) => void>();

  const server = {
    registerSettings() {
      return {
        async read() {
          return { status: "ready" as const, values: current };
        },
        subscribe(listener: (state: { status: "ready"; values: AgentPolicySettings }) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    addHook(name: string, handler: OpenHook) {
      assert.equal(name, "agent.open.before");
      openHook = handler;
      return () => {
        hookRemoved = true;
        openHook = null;
      };
    },
  } as unknown as PluginServerContext;

  return {
    server,
    emitSettings(next: AgentPolicySettings) {
      current = next;
      for (const listener of listeners) {
        listener({ status: "ready", values: next });
      }
    },
    async invokeOpen(overrides: Record<string, unknown> = {}) {
      assert.ok(openHook, "agent.open.before hook should be registered");
      return openHook({
        request: {
          agentId: "agt_1",
          workspaceId: "wks_1",
          provider: "claude",
          cwd: "/tmp",
          reason: "create",
          purpose: "interactive",
          title: null,
          background: false,
          labels: {},
          metadata: {},
          capabilities: {
            tools: true,
            disabledTools: [],
            appendSystemPrompt: true,
            mcpServers: true,
          },
          tools: [],
          env: {},
          mcpServers: {},
          ...overrides,
        },
      });
    },
    isHookRemoved: () => hookRemoved,
  };
}

test("registerAgentPolicyServer injects policies on agent.open.before and respects lifecycle and guards", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });

    const fake = createFakeServer(DEFAULT_AGENT_POLICY_SETTINGS);
    const handle = registerAgentPolicyServer(fake.server, Promise.resolve(true));

    // Feature disabled -> no injection.
    assert.equal(await fake.invokeOpen({ cwd: repo }), undefined);

    // Enable feature -> injects writing + git, preserving existing appendSystemPrompt.
    const stop = handle.start();
    const opened = await fake.invokeOpen({ cwd: repo, appendSystemPrompt: ["Existing rule"] });
    assert.deepEqual(opened?.appendSystemPrompt, ["Existing rule", WRITING_POLICY, GIT_POLICY]);

    // Guards: background, history, helper agent, unsupported capability.
    assert.equal(await fake.invokeOpen({ cwd: repo, background: true }), undefined);
    assert.equal(await fake.invokeOpen({ cwd: repo, purpose: "history" }), undefined);
    assert.equal(await fake.invokeOpen({ cwd: repo, metadata: { [AUTO_TAB_NAME_HELPER_KEY]: true } }), undefined);
    assert.equal(
      await fake.invokeOpen({
        cwd: repo,
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: false, mcpServers: true },
      }),
      undefined,
    );

    // Live settings update disables git and enables byline.
    fake.emitSettings({
      writing: true,
      git: false,
      rails: false,
      byline: true,
      bylineConfig: { agent: "Azade", human: "Francois", emoji: "", url: "" },
    });
    const updated = await fake.invokeOpen({ cwd: repo });
    assert.equal((updated?.appendSystemPrompt as string[]).length, 2);
    assert.equal((updated?.appendSystemPrompt as string[])[0], WRITING_POLICY);
    assert.ok((updated?.appendSystemPrompt as string[])[1]?.startsWith("# Byline policy"));

    // Disable feature -> stops injecting.
    stop();
    assert.equal(await fake.invokeOpen({ cwd: repo }), undefined);

    // Shutdown removes hook.
    await handle.shutdown();
    assert.equal(fake.isHookRemoved(), true);
  });
});

test("registerAgentPolicyServer warns once when byline is on but its config is invalid", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const empty = { agent: "", human: "", emoji: "", url: "" };
  const fake = createFakeServer({ ...DEFAULT_AGENT_POLICY_SETTINGS, byline: true, bylineConfig: empty });
  const handle = registerAgentPolicyServer(fake.server, Promise.resolve(true));
  const stop = handle.start();
  await fake.invokeOpen({ cwd: "/tmp" });
  fake.emitSettings({ ...DEFAULT_AGENT_POLICY_SETTINGS, byline: true, bylineConfig: empty });
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /byline is on but skipped: Byline needs both Agent and Human names/);

  fake.emitSettings({ ...DEFAULT_AGENT_POLICY_SETTINGS, byline: true, bylineConfig: { ...empty, agent: "Azade", human: "Francois" } });
  fake.emitSettings({ ...DEFAULT_AGENT_POLICY_SETTINGS, byline: false, bylineConfig: empty });
  assert.equal(warn.mock.callCount(), 1);

  stop();
  await handle.shutdown();
});

test("wrapPoliciesForGemini tags each policy and puts the precedence note first", () => {
  const wrapped = wrapPoliciesForGemini([WRITING_POLICY, GIT_POLICY]);
  assert.equal(wrapped[0], GEMINI_POLICY_PRECEDENCE);
  assert.ok(wrapped[1]?.startsWith("<writing_policy>\nThis policy covers"));
  assert.ok(wrapped[1]?.endsWith("\n</writing_policy>"));
  assert.ok(wrapped[2]?.startsWith("<git_policy>\n- Ship changes as a PR."));
  assert.ok(!wrapped.some((block) => block.includes("# Writing policy")));
});

test("registerAgentPolicyServer wraps policies for antigravity accounts only on create", async () => {
  await withTempDir(async (dir) => {
    const fake = createFakeServer(DEFAULT_AGENT_POLICY_SETTINGS);
    const handle = registerAgentPolicyServer(fake.server, Promise.resolve(true));
    const stop = handle.start();
    const gemini = await fake.invokeOpen({ cwd: dir, provider: "antigravity", reason: "create" });
    assert.deepEqual(gemini?.appendSystemPrompt, wrapPoliciesForGemini([WRITING_POLICY]));
    const geminiWork = await fake.invokeOpen({ cwd: dir, provider: "antigravity-work", reason: "create" });
    assert.deepEqual(geminiWork?.appendSystemPrompt, wrapPoliciesForGemini([WRITING_POLICY]));
    assert.equal(await fake.invokeOpen({ cwd: dir, provider: "antigravity", reason: "resume" }), undefined);
    assert.equal(await fake.invokeOpen({ cwd: dir, provider: "antigravity-work", reason: "refresh" }), undefined);
    const claude = await fake.invokeOpen({ cwd: dir, provider: "claude", reason: "resume" });
    assert.deepEqual(claude?.appendSystemPrompt, [WRITING_POLICY]);
    stop();
    await handle.shutdown();
  });
});
