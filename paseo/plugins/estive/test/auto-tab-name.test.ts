import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAutoTabNameServer } from "../server/auto-tab-name/index.ts";
import {
  buildTabNamePrompt,
  deriveProvisionalAgentTitle,
  extractConversationExcerpt,
  formatProviderSpec,
  hasEnoughPromptSignal,
  isProvisionalOrEmptyTitle,
  normalizeTabTitle,
  parseTabNameResponse,
  resolveTabNameProviders,
} from "../server/auto-tab-name/naming.ts";
import type { LocalDaemonConnection } from "../server/local-paseo.ts";
import { AUTO_TAB_NAME_HELPER_KEY, AUTO_TAB_NAME_METADATA_KEY, autoTabNameRenameRpc } from "../shared/auto-tab-name/index.ts";

test("deriveProvisionalAgentTitle mirrors Paseo's first-line 60-char slice", () => {
  assert.equal(deriveProvisionalAgentTitle("\n   Fix   OAuth refresh loop  \nsecond line"), "Fix OAuth refresh loop");
  const long = "a".repeat(80);
  assert.equal(deriveProvisionalAgentTitle(long), "a".repeat(60));
  assert.equal(deriveProvisionalAgentTitle("   \n  "), null);
});

test("isProvisionalOrEmptyTitle protects manual renames while matching provisional titles", () => {
  const prompt = "Refactor the webhook retry queue so dead-letter jobs are persisted";
  const provisional = deriveProvisionalAgentTitle(prompt);
  assert.equal(isProvisionalOrEmptyTitle(null, prompt), true);
  assert.equal(isProvisionalOrEmptyTitle("", prompt), true);
  assert.equal(isProvisionalOrEmptyTitle(provisional, prompt), true);
  assert.equal(isProvisionalOrEmptyTitle("My custom tab", prompt), false);
});

test("hasEnoughPromptSignal distinguishes concrete prompts from vague openers", () => {
  assert.equal(hasEnoughPromptSignal("hi"), false);
  assert.equal(hasEnoughPromptSignal("fix this"), false);
  assert.equal(hasEnoughPromptSignal("please check this again!"), false);
  assert.equal(hasEnoughPromptSignal("can you help me with this?"), false);
  assert.equal(hasEnoughPromptSignal("peux-tu regarder ça stp ?"), false);
  assert.equal(hasEnoughPromptSignal("what is wrong here"), false);

  assert.equal(hasEnoughPromptSignal("Fix OAuth token rotation in proxy"), true);
  assert.equal(hasEnoughPromptSignal("Review PR #152 please"), true);
  assert.equal(hasEnoughPromptSignal("Debug server/http.ts crash"), true);
  assert.equal(hasEnoughPromptSignal("Investigate flaky Playwright login spec"), true);
});

test("parseTabNameResponse & normalizeTabTitle enforce compact sentence-case titles", () => {
  assert.equal(parseTabNameResponse('{"title": "oauth token rotation."}'), "Oauth token rotation");
  assert.equal(parseTabNameResponse('{"title": "OAuth rotation"}'), "OAuth rotation");
  assert.equal(parseTabNameResponse('```json\n{"title": "PR #152 review!"}\n```'), "PR #152 review");
  assert.equal(parseTabNameResponse('Here you go: {"title": "Fix PR #152 timeout"}'), "Fix PR #152 timeout");
  assert.equal(parseTabNameResponse("Title: `flaky test fix`"), "Flaky test fix");

  // Preserves intentional mixed-case leads like iOS / macOS / gRPC.
  assert.equal(normalizeTabTitle("iOS scroll lag"), "iOS scroll lag");
  assert.equal(normalizeTabTitle("gRPC retry backoff"), "gRPC retry backoff");

  // Trims verbose titles down to compact 3 words / <= 28 chars without mid-word cuts.
  assert.equal(normalizeTabTitle("Refactor the entire authentication middleware pipeline for production"), "Refactor the entire");
  assert.equal(normalizeTabTitle("Superlongidentifierwithoutspacesandmorechars"), "Superlongidentifierwithoutsp");

  // Rejects placeholder / garbage titles.
  assert.equal(normalizeTabTitle("Untitled"), null);
  assert.equal(normalizeTabTitle("chat"), null);
  assert.equal(normalizeTabTitle("   "), null);
});

test("extractConversationExcerpt handles prompt-only and exchange modes", () => {
  const entries = [
    { item: { type: "user_message", text: "Fix this" } },
    { item: { type: "tool_call", name: "read_file" } },
    { item: { type: "assistant_message", text: "Found a null pointer in airial egress rules." } },
  ];

  const promptOnly = extractConversationExcerpt(entries, "prompt-only");
  assert.equal(promptOnly.firstUserPrompt, "Fix this");
  assert.equal(promptOnly.userMessageCount, 1);
  assert.equal(promptOnly.hasAssistantReply, false);
  assert.equal(promptOnly.source, "User: Fix this");

  const exchange = extractConversationExcerpt(entries, "exchange");
  assert.equal(exchange.hasAssistantReply, true);
  assert.equal(exchange.source, "User: Fix this\n\nAssistant: Found a null pointer in airial egress rules.");
});

test("buildTabNamePrompt includes optional host instructions", () => {
  const plain = buildTabNamePrompt("User: Fix login");
  assert.match(plain, /2 to 3 words/);
  assert.match(plain, /Sentence case/);
  assert.doesNotMatch(plain, /Additional host instructions/);

  const withHost = buildTabNamePrompt("User: Fix login", "Write titles in French.");
  assert.match(withHost, /Additional host instructions/);
  assert.match(withHost, /Write titles in French\./);
});

test("resolveTabNameProviders respects manual metadataGeneration.providers and automatic fast defaults", () => {
  const snapshotEntries = [
    {
      provider: "claude",
      status: "ready",
      enabled: true,
      models: [
        {
          id: "claude-opus-4-6",
          label: "Claude Opus",
          isDefault: true,
          thinkingOptions: [{ id: "low" }, { id: "high" }],
          defaultThinkingOptionId: "high",
        },
        {
          id: "claude-haiku-4-5",
          label: "Claude Haiku 4.5",
          thinkingOptions: [{ id: "low" }, { id: "high" }],
          defaultThinkingOptionId: "high",
        },
      ],
    },
    {
      provider: "codex",
      status: "available",
      enabled: true,
      models: [
        {
          id: "gpt-5.4-mini",
          label: "GPT-5.4 Mini",
          thinkingOptions: [{ id: "low" }, { id: "medium" }],
          defaultThinkingOptionId: "medium",
        },
      ],
    },
    {
      provider: "copilot",
      status: "unavailable",
      enabled: false,
      models: [{ id: "haiku-fake", label: "Haiku" }],
    },
  ];

  // Automatic mode prefers fast models with lowest thinking, then target fallback provider.
  const auto = resolveTabNameProviders({
    configuredProviders: [],
    snapshotEntries,
    fallbackProvider: "claude",
  });
  assert.deepEqual(auto, [
    { provider: "claude", model: "claude-haiku-4-5", thinkingOptionId: "low" },
    { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "low" },
    { provider: "claude", model: "claude-opus-4-6", thinkingOptionId: "low" },
  ]);
  assert.equal(formatProviderSpec(auto[0]), "claude/claude-haiku-4-5");

  // Manual mode uses only configured providers in order.
  const manual = resolveTabNameProviders({
    configuredProviders: [{ provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "medium" }],
    snapshotEntries,
    fallbackProvider: "claude",
  });
  assert.deepEqual(manual, [{ provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "medium" }]);
});

// --- Lifecycle integration harness ---

interface FakeAgentState {
  id: string;
  provider: string;
  cwd: string;
  title: string | null;
  background: boolean;
  parentAgentId: string | null;
  metadata: Record<string, unknown>;
  entries: { item: { type: string; text?: string } }[];
}

function createHarness(
  options: {
    helperReplies?: string[];
    onHelperCreated?: (input: Record<string, unknown>) => void | Promise<void>;
    onTimelineRefetch?: () => void | Promise<void>;
  } = {},
) {
  const hooks = new Map<string, ((payload: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown>)[]>();
  const rpcHandlers = new Map<string, (input: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown>>();
  const agents = new Map<string, FakeAgentState>();
  const renamed: { agentId: string; name: string }[] = [];
  const deletedHelpers: string[] = [];
  const createdHelpers: Record<string, unknown>[] = [];
  const replies = [...(options.helperReplies ?? ['{"title": "OAuth token rotation"}'])];
  let helperCounter = 0;

  const server = {
    addHook(name: string, handler: (payload: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown>) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const current = hooks.get(name);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    handle(contract: { name: string }, handler: (input: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown>) {
      rpcHandlers.set(contract.name, handler);
      return () => {
        rpcHandlers.delete(contract.name);
      };
    },
  } as unknown as PluginServerContext;

  const paseo = {
    config: {
      async get() {
        return {
          requestId: "cfg-1",
          config: {
            metadataGeneration: {
              providers: [],
            },
          },
        };
      },
    },
    providers: {
      async snapshot() {
        return {
          entries: [
            {
              provider: "claude",
              status: "available",
              enabled: true,
              models: [
                {
                  id: "claude-haiku-4-5",
                  label: "Claude Haiku 4.5",
                  thinkingOptions: [{ id: "low" }, { id: "high" }],
                  defaultThinkingOptionId: "high",
                },
              ],
            },
          ],
        };
      },
    },
    agents: {
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            const agent = agents.get(agentId);
            if (!agent) return null;
            return { agent: { ...agent, metadata: { ...agent.metadata } }, project: null };
          },
          async setMetadata(patch: Record<string, unknown>) {
            const agent = agents.get(agentId);
            if (!agent) return;
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete agent.metadata[key];
              else agent.metadata[key] = value;
            }
          },
          timeline: {
            async refetch() {
              await options.onTimelineRefetch?.();
              const agent = agents.get(agentId);
              return { entries: agent ? [...agent.entries] : [] };
            },
          },
        };
      },
      async create(input: Record<string, unknown>) {
        createdHelpers.push(input);
        await options.onHelperCreated?.(input);
        const helperId = `helper-${++helperCounter}`;
        const reply = replies.shift() ?? '{"title": "Fallback title"}';
        return {
          id: helperId,
          async waitForFinish() {
            return { status: "idle", final: null, error: null, lastMessage: reply };
          },
          async archive() {
            return { archivedAt: new Date().toISOString() };
          },
          timeline: {
            async refetch() {
              return { entries: [] };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;

  const localConn = {
    paseo,
    daemonClient: {
      async updateAgent(agentId: string, updates: { name?: string }) {
        if (typeof updates.name === "string") {
          renamed.push({ agentId, name: updates.name });
          const agent = agents.get(agentId);
          if (agent) agent.title = updates.name;
        }
      },
      async deleteAgent(agentId: string) {
        deletedHelpers.push(agentId);
      },
    },
    async close() {},
  } as unknown as LocalDaemonConnection;

  const handle = registerAutoTabNameServer(server, {
    connectLocal: async () => localConn,
  });

  async function emitHook(name: string, payload: unknown) {
    let result: unknown;
    for (const handler of [...(hooks.get(name) ?? [])]) {
      result = await handler(payload, { paseo });
    }
    return result;
  }

  async function callRpc(name: string, input: unknown) {
    const handler = rpcHandlers.get(name);
    assert.ok(handler, `missing rpc handler ${name}`);
    return handler(input, { paseo });
  }

  return { handle, agents, renamed, deletedHelpers, createdHelpers, emitHook, callRpc };
}

async function flushAsync() {
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("renames untitled tab immediately on first meaningful prompt and cleans up helper agent", async () => {
  const h = createHarness({ helperReplies: ['{"title": "OAuth token rotation"}'] });
  const stop = h.handle.start();

  const createResult = (await h.emitHook("agent.create.before", {
    request: { config: { provider: "claude", cwd: "/repo" }, metadata: {} },
  })) as { metadata: Record<string, unknown> };
  assert.equal(createResult.metadata[AUTO_TAB_NAME_METADATA_KEY], "pending");

  const prompt = "Fix OAuth token rotation in the local refresh proxy";
  const agent: FakeAgentState = {
    id: "agent-1",
    provider: "claude",
    cwd: "/repo",
    title: deriveProvisionalAgentTitle(prompt),
    background: false,
    parentAgentId: null,
    metadata: { ...createResult.metadata },
    entries: [{ item: { type: "user_message", text: prompt } }],
  };
  h.agents.set(agent.id, agent);

  await h.emitHook("agent.turn.before", { agent, turnId: "turn-1" });
  await flushAsync();

  assert.deepEqual(h.renamed, [{ agentId: "agent-1", name: "OAuth token rotation" }]);
  assert.equal(agent.title, "OAuth token rotation");
  assert.equal(agent.metadata[AUTO_TAB_NAME_METADATA_KEY], "done");
  assert.equal(h.createdHelpers.length, 1);
  assert.equal(h.createdHelpers[0].background, true);
  assert.equal((h.createdHelpers[0].metadata as Record<string, unknown>)[AUTO_TAB_NAME_HELPER_KEY], true);
  assert.deepEqual(h.deletedHelpers, ["helper-1"]);

  stop();
  await h.handle.shutdown();
});

test("defers vague first prompt to agent.turn.after and uses the first exchange", async () => {
  const h = createHarness({ helperReplies: ['{"title": "Airial egress fix"}'] });
  const stop = h.handle.start();

  const agent: FakeAgentState = {
    id: "agent-2",
    provider: "claude",
    cwd: "/repo",
    title: deriveProvisionalAgentTitle("fix this"),
    background: false,
    parentAgentId: null,
    metadata: { [AUTO_TAB_NAME_METADATA_KEY]: "pending" },
    entries: [{ item: { type: "user_message", text: "fix this" } }],
  };
  h.agents.set(agent.id, agent);

  await h.emitHook("agent.turn.before", { agent, turnId: "turn-1" });
  await flushAsync();
  assert.equal(h.renamed.length, 0);
  assert.equal(h.createdHelpers.length, 0);

  agent.entries.push({ item: { type: "assistant_message", text: "Fixed the Airial egress proxy allowlist." } });
  await h.emitHook("agent.turn.after", { agent, turnId: "turn-1", outcome: { kind: "completed" } });
  await flushAsync();

  assert.deepEqual(h.renamed, [{ agentId: "agent-2", name: "Airial egress fix" }]);
  assert.equal(agent.metadata[AUTO_TAB_NAME_METADATA_KEY], "done");
  assert.match(String(h.createdHelpers[0].prompt), /Assistant: Fixed the Airial egress proxy allowlist/);

  stop();
  await h.handle.shutdown();
});

test("preserves manual rename if user renames tab while title generation is in flight", async () => {
  let agentRef!: FakeAgentState;
  const h = createHarness({
    helperReplies: ['{"title": "Generated title"}'],
    onHelperCreated: () => {
      // Simulate user renaming the tab while the helper is running.
      agentRef.title = "Manual title";
    },
  });
  const stop = h.handle.start();

  const prompt = "Refactor sidebar shortcuts popover layout";
  agentRef = {
    id: "agent-3",
    provider: "claude",
    cwd: "/repo",
    title: deriveProvisionalAgentTitle(prompt),
    background: false,
    parentAgentId: null,
    metadata: { [AUTO_TAB_NAME_METADATA_KEY]: "pending" },
    entries: [{ item: { type: "user_message", text: prompt } }],
  };
  h.agents.set(agentRef.id, agentRef);

  await h.emitHook("agent.turn.before", { agent: agentRef, turnId: "turn-1" });
  await flushAsync();

  assert.equal(h.renamed.length, 0);
  assert.equal(agentRef.title, "Manual title");
  assert.equal(agentRef.metadata[AUTO_TAB_NAME_METADATA_KEY], "done");

  stop();
  await h.handle.shutdown();
});

test("skips explicitly titled agents, subagents, background agents, and existing multi-turn tabs", async () => {
  const h = createHarness();
  const stop = h.handle.start();

  const explicitCreate = (await h.emitHook("agent.create.before", {
    request: { config: { provider: "claude", cwd: "/repo", title: "Telegram: Dev" }, metadata: {} },
  })) as { metadata: Record<string, unknown> };
  assert.equal(explicitCreate.metadata[AUTO_TAB_NAME_METADATA_KEY], "skipped");

  // Subagent & background agent are ignored.
  const subagent: FakeAgentState = {
    id: "sub-1",
    provider: "claude",
    cwd: "/repo",
    title: null,
    background: false,
    parentAgentId: "agent-1",
    metadata: { [AUTO_TAB_NAME_METADATA_KEY]: "pending" },
    entries: [{ item: { type: "user_message", text: "Research the database schema migration" } }],
  };
  const bgAgent: FakeAgentState = {
    ...subagent,
    id: "bg-1",
    parentAgentId: null,
    background: true,
  };
  const multiTurn: FakeAgentState = {
    id: "old-1",
    provider: "claude",
    cwd: "/repo",
    title: deriveProvisionalAgentTitle("Investigate memory leak in watcher"),
    background: false,
    parentAgentId: null,
    metadata: {},
    entries: [
      { item: { type: "user_message", text: "Investigate memory leak in watcher" } },
      { item: { type: "assistant_message", text: "Checking now." } },
      { item: { type: "user_message", text: "Now patch it too." } },
    ],
  };
  h.agents.set(subagent.id, subagent);
  h.agents.set(bgAgent.id, bgAgent);
  h.agents.set(multiTurn.id, multiTurn);

  await h.emitHook("agent.turn.before", { agent: subagent, turnId: "t1" });
  await h.emitHook("agent.turn.before", { agent: bgAgent, turnId: "t1" });
  await h.emitHook("agent.turn.before", { agent: multiTurn, turnId: "t2" });
  await flushAsync();

  assert.equal(h.createdHelpers.length, 0);
  assert.equal(multiTurn.metadata[AUTO_TAB_NAME_METADATA_KEY], "skipped");

  stop();
  await h.handle.shutdown();
});

test("autoTabName.rename RPC force-renames an existing titled tab on demand", async () => {
  const h = createHarness({ helperReplies: ['{"title": "Docker build cache"}'] });
  const stop = h.handle.start();

  const agent: FakeAgentState = {
    id: "agent-rpc",
    provider: "claude",
    cwd: "/repo",
    title: "Old manual name",
    background: false,
    parentAgentId: null,
    metadata: { [AUTO_TAB_NAME_METADATA_KEY]: "done" },
    entries: [
      { item: { type: "user_message", text: "Speed up our Docker build cache on CI" } },
      { item: { type: "assistant_message", text: "Enabled BuildKit registry caching." } },
    ],
  };
  h.agents.set(agent.id, agent);

  const result = await h.callRpc(autoTabNameRenameRpc.name, { agentId: "agent-rpc" });
  assert.deepEqual(result, { status: "renamed", title: "Docker build cache" });
  assert.equal(agent.title, "Docker build cache");

  stop();
  await h.handle.shutdown();
});

test("handles race when agent.turn.after fires while vague turn.before check is still in flight", async () => {
  let releaseTimeline!: () => void;
  let calls = 0;
  const h = createHarness({
    helperReplies: ['{"title": "Webhook retry fix"}'],
    onTimelineRefetch: async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseTimeline = resolve;
        });
      }
    },
  });
  const stop = h.handle.start();

  const agent: FakeAgentState = {
    id: "agent-race",
    provider: "claude",
    cwd: "/repo",
    title: deriveProvisionalAgentTitle("check this"),
    background: false,
    parentAgentId: null,
    metadata: { [AUTO_TAB_NAME_METADATA_KEY]: "pending" },
    entries: [{ item: { type: "user_message", text: "check this" } }],
  };
  h.agents.set(agent.id, agent);

  await h.emitHook("agent.turn.before", { agent, turnId: "turn-1" });
  // Turn completes before turn.before's timeline fetch resolves.
  agent.entries.push({ item: { type: "assistant_message", text: "Fixed webhook retry backoff bug." } });
  await h.emitHook("agent.turn.after", { agent, turnId: "turn-1", outcome: { kind: "completed" } });

  releaseTimeline();
  await flushAsync();

  assert.deepEqual(h.renamed, [{ agentId: "agent-race", name: "Webhook retry fix" }]);
  assert.equal(agent.metadata[AUTO_TAB_NAME_METADATA_KEY], "done");

  stop();
  await h.handle.shutdown();
});
