import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { FallbackExecutor, ReplayImagePayload } from "../server/model-fallback/daemon.ts";
import {
  ExhaustedTargetTracker,
  SwitchGuard,
  applyPreemptionToSessionConfig,
  extractTurnUserPrompt,
  isQuotaOrCapacityError,
  matchFallbackRule,
  pickNextTarget,
  pickPreemptTarget,
  resolveAliasOnChain,
} from "../server/model-fallback/fallback.ts";
import { registerModelFallbackServer } from "../server/model-fallback/index.ts";
import {
  DEFAULT_ERROR_PATTERNS,
  type FallbackSettings,
  type ResolvedFallbackTarget,
  extractFallbackChainAliases,
  fallbackClearExhaustedRpc,
  fallbackSettingsSchema,
  fallbackStatusRpc,
  resolveFallbackSettings,
  resolveFallbackTarget,
} from "../shared/model-fallback/settings.ts";

describe("model-fallback", () => {
  const settings = resolveFallbackSettings(
    fallbackSettingsSchema.parse({
      rules: [
        {
          id: "default-chain",
          chain: [
            "antigravity/gemini-4-neon",
            "pi/anthropic/claude-sonnet-5-5",
            { provider: "pi", model: "openai/gpt-6.2-sol", thinkingOptionId: "high" },
          ],
          maxSwitchesPerWindow: 4,
          windowSeconds: 300,
        },
      ],
    }),
  );

  it("parses string shorthands and object targets cleanly", () => {
    assert.deepEqual(resolveFallbackTarget("codex"), { provider: "codex" });
    assert.deepEqual(resolveFallbackTarget("claude/claude-sonnet-5-5"), {
      provider: "claude",
      model: "claude-sonnet-5-5",
    });
    assert.deepEqual(resolveFallbackTarget("pi/anthropic/claude-sonnet-5-5"), {
      provider: "pi",
      model: "anthropic/claude-sonnet-5-5",
    });
    assert.throws(() => fallbackSettingsSchema.parse({ rules: [{ id: "bad", chain: ["claude/"] }] }));
    assert.throws(() => fallbackSettingsSchema.parse({ rules: [{ id: "bad", chain: ["/model"] }] }));
  });

  it("matches quota, credit, rate-limit, Claude limit, and 529 overloaded errors", () => {
    assert.equal(isQuotaOrCapacityError({ message: "HTTP 429 rate limit exceeded" }, DEFAULT_ERROR_PATTERNS), true);
    assert.equal(isQuotaOrCapacityError({ message: "No capacity available (HTTP 503)" }, DEFAULT_ERROR_PATTERNS), true);
    assert.equal(isQuotaOrCapacityError({ message: "HTTP 529 API temporarily unavailable" }, DEFAULT_ERROR_PATTERNS), true);
    assert.equal(isQuotaOrCapacityError({ message: "You've hit your limit · resets 3pm" }, DEFAULT_ERROR_PATTERNS), true);
    assert.equal(isQuotaOrCapacityError({ message: "Credit balance too low" }, DEFAULT_ERROR_PATTERNS), true);
    assert.equal(isQuotaOrCapacityError({ message: "SyntaxError: unexpected token" }, DEFAULT_ERROR_PATTERNS), false);
  });

  it("advances across providers and models in the chain without repeating excluded targets", () => {
    const rule = settings.rules[0];
    const first = pickNextTarget(rule, "antigravity", "gemini-4-neon", new Set());
    assert.deepEqual(first, { provider: "pi", model: "anthropic/claude-sonnet-5-5" });

    const second = pickNextTarget(
      rule,
      "pi",
      "anthropic/claude-sonnet-5-5",
      new Set(["antigravity/gemini-4-neon", "pi/anthropic/claude-sonnet-5-5"]),
    );
    assert.deepEqual(second, { provider: "pi", model: "openai/gpt-6.2-sol", thinkingOptionId: "high" });

    const third = pickNextTarget(
      rule,
      "pi",
      "openai/gpt-6.2-sol",
      new Set(["antigravity/gemini-4-neon", "pi/anthropic/claude-sonnet-5-5", "pi/openai/gpt-6.2-sol"]),
    );
    assert.equal(third, null);
  });

  it("allows rapid cascading switches by default (cooldownSeconds=0) while enforcing sliding-window limits", () => {
    const rule = { ...settings.rules[0], maxSwitchesPerWindow: 2 };
    const guard = new SwitchGuard();
    assert.equal(guard.canSwitch("agt_1", rule, 10_000).allowed, true);
    guard.record("agt_1", "antigravity/gemini-4-neon", "pi/anthropic/claude-sonnet-5-5", 10_000);

    // Immediate second failure 500ms later still cascades cleanly
    const rapid = guard.canSwitch("agt_1", rule, 10_500);
    assert.equal(rapid.allowed, true);
    assert.ok(rapid.triedKeys.has("antigravity/gemini-4-neon"));
    assert.ok(rapid.triedKeys.has("pi/anthropic/claude-sonnet-5-5"));

    guard.record("agt_1", "pi/anthropic/claude-sonnet-5-5", "pi/openai/gpt-6.2-sol", 10_500);
    const blocked = guard.canSwitch("agt_1", rule, 25_000);
    assert.equal(blocked.allowed, false);
    assert.match(blocked.reason ?? "", /maxSwitchesPerWindow/);

    // Window expiry allows switching again
    assert.equal(guard.canSwitch("agt_1", rule, 320_000).allowed, true);
  });

  it("enforces explicit cooldownSeconds when configured", () => {
    const rule = { ...settings.rules[0], cooldownSeconds: 5 };
    const guard = new SwitchGuard();
    guard.record("agt_1", "antigravity/gemini-4-neon", "pi/anthropic/claude-sonnet-5-5", 10_000);
    assert.equal(guard.canSwitch("agt_1", rule, 12_000).allowed, false);
    assert.equal(guard.canSwitch("agt_1", rule, 15_000).allowed, true);
  });

  it("extracts user prompt filtered by turnId and preserves image attachments", () => {
    const entries = [
      { turnId: "turn_1", item: { type: "user_message" as const, text: "older turn" } },
      {
        turnId: "turn_2",
        item: {
          type: "user_message" as const,
          text: "",
          images: [{ id: "img_1", fileName: "shot.png", mimeType: "image/png", size: 12, path: "/tmp/shot.png" }],
        },
      },
      { turnId: "turn_2", item: { type: "error" as const, message: "429 quota" } },
    ];
    assert.deepEqual(extractTurnUserPrompt(entries, "turn_2"), {
      text: "",
      images: [{ id: "img_1", fileName: "shot.png", mimeType: "image/png", size: 12, path: "/tmp/shot.png" }],
    });
    assert.equal(extractTurnUserPrompt(entries, "turn_3"), null);
  });

  it("matches rules with optional provider/workspace/metadata and includeSubagents filters", () => {
    assert.equal(
      matchFallbackRule(settings, {
        provider: "antigravity",
        workspaceId: "wks_1",
        metadata: {},
        parentAgentId: "agt_parent",
      })?.id,
      "default-chain",
    );

    const noSubagents = resolveFallbackSettings(
      fallbackSettingsSchema.parse({
        rules: [{ id: "root-only", chain: ["antigravity", "claude"], includeSubagents: false }],
      }),
    );
    assert.equal(
      matchFallbackRule(noSubagents, {
        provider: "antigravity",
        workspaceId: "wks_1",
        metadata: {},
        parentAgentId: "agt_parent",
      }),
      null,
    );
    assert.equal(
      matchFallbackRule(noSubagents, {
        provider: "antigravity",
        workspaceId: "wks_1",
        metadata: {},
        parentAgentId: null,
      })?.id,
      "root-only",
    );
  });

  it("preempts exhausted targets on creation without touching healthy targets and strips cross-provider options", () => {
    const tracker = new ExhaustedTargetTracker();
    tracker.markExhausted("antigravity/gemini-4-neon", 300, "429 quota", 1_000);
    const rule = settings.rules[0];

    // Healthy requested target is untouched
    assert.equal(pickPreemptTarget(rule, "codex", "gpt-5.4", tracker.getExhaustedKeys(2_000)), null);
    assert.equal(pickPreemptTarget(rule, "antigravity", "gemini-4-carbon", tracker.getExhaustedKeys(2_000)), null);

    // Exhausted requested target is preempted to next healthy target
    const next = pickPreemptTarget(rule, "antigravity", "gemini-4-neon", tracker.getExhaustedKeys(2_000));
    assert.deepEqual(next, { provider: "pi", model: "anthropic/claude-sonnet-5-5" });

    // Cross-provider preemption clears incompatible mode/thinking/providerOptions
    const rewritten = applyPreemptionToSessionConfig(
      {
        provider: "antigravity",
        cwd: "/tmp/work",
        model: "gemini-4-neon",
        modeId: "full-access",
        thinkingOptionId: "xhigh",
        providerOptions: { someOldFlag: true },
      },
      next!,
    );
    assert.deepEqual(rewritten, {
      provider: "pi",
      cwd: "/tmp/work",
      model: "anthropic/claude-sonnet-5-5",
    });

    // After TTL expires, target is healthy again
    assert.equal(pickPreemptTarget(rule, "antigravity", "gemini-4-neon", tracker.getExhaustedKeys(400_000)), null);
  });
});

describe("registerModelFallbackServer integration", () => {
  function createMockServer(initialSettings: FallbackSettings | { invalid: string }) {
    type HookHandler = (payload: any, ctx: any) => Promise<any>;
    const hooks = new Map<string, HookHandler>();
    const rpcs = new Map<string, (input: any) => Promise<any>>();
    const notifications: Array<{ title: string; body?: string }> = [];
    const subscribers = new Set<(state: any) => void>();

    const makeSettingsState = () =>
      "invalid" in initialSettings
        ? { status: "invalid" as const, error: initialSettings.invalid, revision: "rev_1" }
        : { status: "ready" as const, values: initialSettings, revision: "rev_1" };

    const server = {
      registerSettings() {
        return {
          async read() {
            return makeSettingsState();
          },
          subscribe(cb: (state: any) => void) {
            subscribers.add(cb);
            return () => subscribers.delete(cb);
          },
        };
      },
      handle(contract: { name: string }, handler: (input: any) => Promise<any>) {
        rpcs.set(contract.name, handler);
        return () => rpcs.delete(contract.name);
      },
      addHook(name: string, handler: HookHandler) {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
      notifications: {
        async send(n: { title: string; body?: string }) {
          notifications.push(n);
        },
      },
    } as unknown as PluginServerContext;

    return { server, hooks, rpcs, notifications };
  }

  it("cascades past failing targets, preempts new subagents, suppresses background/subagent notifications, and tears down cleanly", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "estive-fallback-test-"));
    const imgPath = join(tmpDir, "shot.png");
    writeFileSync(imgPath, Buffer.from("fake-png-bytes"));

    try {
      let clock = 100_000;
      const calls: Array<{
        kind: string;
        agentId: string;
        target: ResolvedFallbackTarget;
        prompt?: string;
        images?: ReplayImagePayload[];
      }> = [];
      let closedCount = 0;

      const executor: FallbackExecutor = {
        async switchModelSameProvider(agentId, target) {
          calls.push({ kind: "same", agentId, target });
        },
        async switchProviderInSession(agentId, target, prompt, images) {
          calls.push({ kind: "provider", agentId, target, prompt, images });
          if (target.provider === "pi") {
            throw new Error("Provider pi is disabled");
          }
        },
        async close() {
          closedCount += 1;
        },
      };

      const { server, hooks, rpcs, notifications } = createMockServer(
        fallbackSettingsSchema.parse({
          rules: [
            {
              id: "main",
              chain: ["antigravity/gemini-4-neon", "pi/anthropic/claude-sonnet-5-5", "claude/claude-opus-5-5", "claude/claude-sonnet-5-5"],
            },
          ],
        }),
      );

      const handle = registerModelFallbackServer(server, Promise.resolve(true), {
        executor,
        now: () => clock,
      });

      // While disabled, hooks are no-ops
      const createHook = hooks.get("agent.create.before")!;
      const turnAfterHook = hooks.get("agent.turn.after")!;
      assert.equal(
        await createHook(
          { request: { config: { provider: "antigravity", cwd: "/tmp", model: "gemini-4-neon" }, workspaceId: "wks_1", metadata: {} } },
          {},
        ),
        undefined,
      );

      // Enable feature live
      const stop = handle.start();

      const sentMessages: Array<{ text: string; options: any }> = [];
      const mockPaseo = {
        agents: {
          ref() {
            return {
              async refresh() {
                return { agent: { runtimeInfo: { provider: "antigravity", model: "gemini-4-neon" } } };
              },
              timeline: {
                async refetch() {
                  return {
                    entries: [
                      { turnId: "turn_old", item: { type: "user_message", text: "stale prompt" } },
                      {
                        turnId: "turn_42",
                        item: {
                          type: "user_message",
                          text: "fix the bug",
                          images: [{ id: "img_1", fileName: "shot.png", mimeType: "image/png", size: 14, path: imgPath }],
                        },
                      },
                    ],
                  };
                },
              },
              async send(text: string, options: any) {
                sentMessages.push({ text, options });
              },
            };
          },
        },
      };

      // Turn fails on antigravity/gemini-4-neon -> tries pi (throws) -> cascades immediately to claude/claude-sonnet-5-5!
      await turnAfterHook(
        {
          agent: {
            id: "agt_1",
            provider: "antigravity",
            workspaceId: "wks_1",
            metadata: {},
            background: false,
            parentAgentId: null,
          },
          turnId: "turn_42",
          outcome: { kind: "failed", error: { message: "HTTP 429 quota exceeded" } },
        },
        { paseo: mockPaseo },
      );

      assert.equal(calls.length, 2);
      assert.equal(calls[0].target.provider, "pi");
      assert.equal(calls[1].target.provider, "claude");
      assert.equal(calls[1].target.model, "claude-opus-5-5");
      assert.equal(calls[1].prompt, "fix the bug");
      assert.deepEqual(calls[1].images, [{ data: Buffer.from("fake-png-bytes").toString("base64"), mimeType: "image/png" }]);
      assert.equal(sentMessages.length, 0);
      assert.equal(notifications.length, 1);

      // Now a subagent created with the exhausted target antigravity/gemini-4-neon is preempted on create!
      const preempted = await createHook(
        {
          request: {
            config: {
              provider: "antigravity",
              cwd: "/tmp",
              model: "gemini-4-neon",
              modeId: "full-access",
              providerOptions: { stale: true },
            },
            workspaceId: "wks_1",
            metadata: {},
          },
        },
        {},
      );
      // Both antigravity/gemini-4-neon (429) and pi/anthropic/claude-sonnet-5-5 (disabled) are marked exhausted,
      // so a new subagent requesting antigravity/gemini-4-neon preempts straight to claude/claude-opus-5-5!
      assert.equal(preempted.config.provider, "claude");
      assert.equal(preempted.config.model, "claude-opus-5-5");
      assert.equal(preempted.config.modeId, undefined);
      assert.equal(preempted.config.providerOptions, undefined);

      // A subagent requesting a healthy target (codex) is NOT preempted
      const untouched = await createHook(
        {
          request: {
            config: { provider: "codex", cwd: "/tmp", model: "gpt-5.4" },
            workspaceId: "wks_1",
            metadata: {},
          },
        },
        {},
      );
      assert.equal(untouched, undefined);

      // Status RPC reports both exhausted targets & recent switches; clearExhausted resets them
      const statusBefore = await rpcs.get(fallbackStatusRpc.name)!({});
      assert.equal(statusBefore.enabled, true);
      assert.equal(statusBefore.activeRuleCount, 1);
      assert.equal(statusBefore.exhaustedTargets.length, 2);
      assert.deepEqual(statusBefore.exhaustedTargets.map((t: { target: string }) => t.target).sort(), [
        "antigravity/gemini-4-neon",
        "pi/anthropic/claude-sonnet-5-5",
      ]);
      assert.equal(statusBefore.recentSwitches.length, 2);

      const cleared = await rpcs.get(fallbackClearExhaustedRpc.name)!({});
      assert.equal(cleared.cleared, 2);

      // Subagent failing same-provider switch suppresses desktop notification and replays via handle.send
      const subagentPaseo = {
        agents: {
          ref() {
            return {
              async refresh() {
                return { agent: { runtimeInfo: { provider: "claude", model: "claude-opus-5-5" } } };
              },
              timeline: {
                async refetch() {
                  return {
                    entries: [{ turnId: "turn_sub", item: { type: "user_message", text: "subtask" } }],
                  };
                },
              },
              async send(text: string, options: any) {
                sentMessages.push({ text, options });
              },
            };
          },
        },
      };
      await turnAfterHook(
        {
          agent: {
            id: "agt_sub",
            provider: "claude",
            workspaceId: "wks_1",
            metadata: {},
            background: false,
            parentAgentId: "agt_1",
          },
          turnId: "turn_sub",
          outcome: { kind: "failed", error: { message: "You've hit your limit · resets 5pm" } },
        },
        { paseo: subagentPaseo },
      );

      assert.equal(calls.at(-1)?.kind, "same");
      assert.equal(calls.at(-1)?.target.model, "claude-sonnet-5-5");
      assert.deepEqual(sentMessages, [{ text: "subtask", options: { activeTurnBehavior: "queue" } }]);
      // Still only 1 notification (subagent did not notify)
      assert.equal(notifications.length, 1);

      stop();
      await handle.shutdown();
      assert.ok(closedCount >= 1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails open in agent.create.before when stored fallback settings are invalid", async () => {
    const { server, hooks } = createMockServer({ invalid: "Malformed JSON" });
    const handle = registerModelFallbackServer(server, Promise.resolve(true));
    const stop = handle.start();

    const result = await hooks.get("agent.create.before")!(
      { request: { config: { provider: "claude", cwd: "/tmp", model: "claude-opus-5-5" }, workspaceId: "wks_1", metadata: {} } },
      {},
    );
    assert.equal(result, undefined);

    stop();
    await handle.shutdown();
  });

  it("supports chain aliases and resolves unavailable aliases to the next available model on the chain", () => {
    const aliased = resolveFallbackSettings(
      fallbackSettingsSchema.parse({
        rules: [
          {
            id: "default",
            chain: [
              { provider: "antigravity", model: "gemini-4-neon", alias: "neon" },
              { provider: "claude", model: "claude-opus-5-5", alias: "opus" },
              { provider: "codex", model: "gpt-6.2-sol", alias: "sol" },
            ],
          },
        ],
      }),
    );

    // Rejects reserved Telegram command names as aliases
    assert.throws(() =>
      fallbackSettingsSchema.parse({
        rules: [{ id: "default", chain: [{ provider: "claude", model: "claude-opus-5-5", alias: "status" }] }],
      }),
    );

    const aliases = extractFallbackChainAliases(aliased);
    assert.deepEqual(
      aliases.map((a) => `${a.alias}:${a.provider}/${a.model}`),
      ["neon:antigravity/gemini-4-neon", "opus:claude/claude-opus-5-5", "sol:codex/gpt-6.2-sol"],
    );

    const rule = aliased.rules[0];
    // Available alias selects itself directly.
    const okRes = resolveAliasOnChain(rule, "neon", new Set());
    assert.equal(okRes?.fellBack, false);
    assert.equal(okRes?.selected?.alias, "neon");

    // Exhausted neon falls back to next model on chain (opus) with reason.
    const fallbackRes = resolveAliasOnChain(
      rule,
      "neon",
      new Set(["antigravity/gemini-4-neon"]),
      new Map([["antigravity/gemini-4-neon", "HTTP 429 rate limit exceeded"]]),
    );
    assert.equal(fallbackRes?.fellBack, true);
    assert.equal(fallbackRes?.selected?.alias, "opus");
    assert.equal(fallbackRes?.selected?.provider, "claude");
    assert.equal(fallbackRes?.selected?.model, "claude-opus-5-5");
    assert.equal(fallbackRes?.reason, "HTTP 429 rate limit exceeded");

    // Exhausted last entry (sol) wraps around to first available entry (neon).
    const wrapRes = resolveAliasOnChain(rule, "sol", new Set(["codex/gpt-6.2-sol"]));
    assert.equal(wrapRes?.fellBack, true);
    assert.equal(wrapRes?.selected?.alias, "neon");

    // All entries exhausted returns selected: null.
    const allDown = resolveAliasOnChain(
      rule,
      "neon",
      new Set(["antigravity/gemini-4-neon", "claude/claude-opus-5-5", "codex/gpt-6.2-sol"]),
    );
    assert.equal(allDown?.fellBack, true);
    assert.equal(allDown?.selected, null);
  });
});
