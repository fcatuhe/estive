import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  AUTO_TAB_NAME_HELPER_KEY,
  AUTO_TAB_NAME_METADATA_KEY,
  autoTabNameRenameRpc,
  type AutoTabNameState,
} from "../../shared/auto-tab-name/index.ts";
import { type LocalDaemonConnection, connectLocalPaseo } from "../local-paseo.ts";
import {
  buildTabNamePrompt,
  extractConversationExcerpt,
  formatProviderSpec,
  hasEnoughPromptSignal,
  isProvisionalOrEmptyTitle,
  parseTabNameResponse,
  resolveTabNameProviders,
  TAB_NAME_OUTPUT_SCHEMA,
  type ResolvedGenerationProvider,
} from "./naming.ts";

const PER_CANDIDATE_TIMEOUT_MS = 25_000;
const TOTAL_DEADLINE_MS = 45_000;
const TIMELINE_FETCH_LIMIT = 24;

export interface AutoTabNameServerHandle {
  start: () => () => void;
  shutdown: () => Promise<void>;
}

export interface AutoTabNameServerDeps {
  connectLocal?: () => Promise<LocalDaemonConnection>;
  perCandidateTimeoutMs?: number;
  totalDeadlineMs?: number;
}

function getTabNameState(metadata: Record<string, unknown> | null | undefined): AutoTabNameState | null {
  const value = metadata?.[AUTO_TAB_NAME_METADATA_KEY];
  if (value === "pending" || value === "done" || value === "skipped") return value;
  return null;
}

function isHelperAgent(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.[AUTO_TAB_NAME_HELPER_KEY] === true;
}

function ensureHelperCwd(): string {
  const dir = join(tmpdir(), "estive-tab-name");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function registerAutoTabNameServer(server: PluginServerContext, deps: AutoTabNameServerDeps = {}): AutoTabNameServerHandle {
  const connectLocal = deps.connectLocal ?? (() => connectLocalPaseo({ clientId: "paseo-plugin-estive-tab-name" }));
  const perCandidateTimeoutMs = deps.perCandidateTimeoutMs ?? PER_CANDIDATE_TIMEOUT_MS;
  const totalDeadlineMs = deps.totalDeadlineMs ?? TOTAL_DEADLINE_MS;

  let enabled = false;
  let localConn: LocalDaemonConnection | null = null;
  let connectingLocal: Promise<LocalDaemonConnection> | null = null;

  const inFlight = new Set<string>();
  const deferredToTurnAfter = new Set<string>();
  const turnCompletedWhileInFlight = new Map<string, { paseo: PaseoApi; provider: string; cwd: string }>();
  const aborted = { value: false };

  async function ensureLocalConnection(): Promise<LocalDaemonConnection> {
    if (localConn) return localConn;
    if (!connectingLocal) {
      connectingLocal = connectLocal()
        .then((conn) => {
          if (aborted.value) {
            void conn.close().catch(() => {});
            throw new Error("auto-tab-name shutting down");
          }
          localConn = conn;
          return conn;
        })
        .catch((error) => {
          connectingLocal = null;
          throw error;
        });
    }
    return connectingLocal;
  }

  async function closeLocalConnection(): Promise<void> {
    const conn = localConn;
    localConn = null;
    connectingLocal = null;
    if (conn) {
      await conn.close().catch(() => {});
    }
  }

  async function generateTitleWithCandidate(
    paseo: PaseoApi,
    candidate: ResolvedGenerationProvider,
    prompt: string,
    timeoutMs: number,
  ): Promise<string | null> {
    const helperCwd = ensureHelperCwd();
    const helper = await paseo.agents.create({
      cwd: helperCwd,
      background: true,
      autoArchive: true,
      title: "Tab name generator",
      metadata: {
        [AUTO_TAB_NAME_HELPER_KEY]: true,
      },
      config: {
        provider: formatProviderSpec(candidate),
        ...(candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
      },
      prompt,
      outputSchema: TAB_NAME_OUTPUT_SCHEMA,
    });

    try {
      const result = await helper.waitForFinish(timeoutMs);
      if (result.status !== "idle") {
        return null;
      }
      if (result.lastMessage) {
        const parsed = parseTabNameResponse(result.lastMessage);
        if (parsed) return parsed;
      }
      // Fallback: read the helper's tail timeline in case lastMessage was empty.
      const timeline = await helper.timeline.refetch({ direction: "tail", limit: 4 }).catch(() => null);
      if (timeline) {
        for (let i = timeline.entries.length - 1; i >= 0; i -= 1) {
          const item = timeline.entries[i]?.item;
          if (item?.type === "assistant_message" && typeof item.text === "string") {
            const parsed = parseTabNameResponse(item.text);
            if (parsed) return parsed;
          }
        }
      }
      return null;
    } finally {
      try {
        const conn = await ensureLocalConnection();
        await conn.daemonClient.deleteAgent(helper.id);
      } catch {
        await helper.archive().catch(() => {});
      }
    }
  }

  async function generateCompactTabTitle(paseo: PaseoApi, source: string, fallbackProvider: string, cwd: string): Promise<string | null> {
    const [configRes, snapshotRes] = await Promise.all([
      paseo.config.get().catch(() => null),
      paseo.providers.snapshot({ cwd }).catch(() => null),
    ]);

    const metadataConfig = configRes?.config?.metadataGeneration;
    const providers = resolveTabNameProviders({
      configuredProviders: metadataConfig?.providers,
      snapshotEntries: snapshotRes?.entries ?? [],
      fallbackProvider,
    });

    if (providers.length === 0) {
      return null;
    }

    const prompt = buildTabNamePrompt(source, metadataConfig?.instructions);
    const deadline = Date.now() + totalDeadlineMs;

    for (const candidate of providers) {
      if (aborted.value) return null;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 1_000) break;

      const candidateTimeout = Math.min(perCandidateTimeoutMs, remainingMs);
      try {
        const title = await generateTitleWithCandidate(paseo, candidate, prompt, candidateTimeout);
        if (title) return title;
      } catch (error) {
        console.warn(
          `[auto-tab-name] candidate ${formatProviderSpec(candidate)} failed:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return null;
  }

  async function markAgentState(paseo: PaseoApi, agentId: string, state: AutoTabNameState): Promise<void> {
    await paseo.agents
      .ref(agentId)
      .setMetadata({ [AUTO_TAB_NAME_METADATA_KEY]: state })
      .catch(() => {});
  }

  async function renameAgentTab(agentId: string, title: string): Promise<void> {
    const conn = await ensureLocalConnection();
    await conn.daemonClient.updateAgent(agentId, { name: title });
  }

  async function runAutoRename(options: {
    paseo: PaseoApi;
    agentId: string;
    provider: string;
    cwd: string;
    mode: "prompt-only" | "exchange";
    force: boolean;
  }): Promise<{ status: "renamed" | "skipped" | "failed"; title: string | null; reason?: string }> {
    const { paseo, agentId, provider, cwd, mode, force } = options;
    if (inFlight.has(agentId)) {
      return { status: "skipped", title: null, reason: "Rename already in progress" };
    }
    inFlight.add(agentId);

    try {
      const handle = paseo.agents.ref(agentId);
      const [refreshed, timeline] = await Promise.all([
        handle.refresh().catch(() => null),
        handle.timeline.refetch({ direction: "tail", limit: TIMELINE_FETCH_LIMIT }).catch(() => null),
      ]);

      const snapshot = refreshed?.agent;
      if (!snapshot || !timeline) {
        return { status: "skipped", title: null, reason: "Agent or timeline unavailable" };
      }

      if (!force) {
        if (snapshot.background) {
          return { status: "skipped", title: null, reason: "Background agent" };
        }
        const currentState = getTabNameState(snapshot.metadata);
        if (currentState === "done" || currentState === "skipped") {
          return { status: "skipped", title: null, reason: `Already ${currentState}` };
        }
      }

      const excerpt = extractConversationExcerpt(timeline.entries, mode);
      if (!excerpt.firstUserPrompt || !excerpt.source) {
        // Timeline may not have persisted the first user message yet on turn.before.
        if (!force && mode === "prompt-only") {
          deferredToTurnAfter.add(agentId);
        }
        return { status: "skipped", title: null, reason: "No user prompt available yet" };
      }

      if (!force) {
        // Never auto-rename an existing multi-turn session that wasn't already pending.
        const currentState = getTabNameState(snapshot.metadata);
        if (currentState !== "pending" && (excerpt.userMessageCount > 1 || timeline.hasOlder === true)) {
          await markAgentState(paseo, agentId, "skipped");
          return { status: "skipped", title: null, reason: "Existing multi-turn conversation" };
        }

        // Respect any explicit or user-edited title.
        if (!isProvisionalOrEmptyTitle(snapshot.title, excerpt.firstUserPrompt)) {
          deferredToTurnAfter.delete(agentId);
          await markAgentState(paseo, agentId, "done");
          return { status: "skipped", title: null, reason: "Tab already has a custom title" };
        }

        // First prompt is too short or vague: defer until turn 1 finishes with an assistant reply.
        if (mode === "prompt-only" && !hasEnoughPromptSignal(excerpt.firstUserPrompt)) {
          deferredToTurnAfter.add(agentId);
          return { status: "skipped", title: null, reason: "Waiting for first reply (vague prompt)" };
        }
      }

      const generated = await generateCompactTabTitle(paseo, excerpt.source, provider, cwd);
      if (!generated) {
        if (!force && mode === "prompt-only") {
          deferredToTurnAfter.add(agentId);
        }
        return { status: "failed", title: null, reason: "Could not generate a compact title" };
      }

      if (!force) {
        // Re-check right before writing so a manual rename during generation always wins.
        const latest = await handle.refresh().catch(() => null);
        const latestTitle = latest?.agent.title;
        if (latest && !isProvisionalOrEmptyTitle(latestTitle, excerpt.firstUserPrompt)) {
          deferredToTurnAfter.delete(agentId);
          await markAgentState(paseo, agentId, "done");
          return { status: "skipped", title: null, reason: "User renamed tab while generating" };
        }
      }

      await renameAgentTab(agentId, generated);
      deferredToTurnAfter.delete(agentId);
      await markAgentState(paseo, agentId, "done");
      return { status: "renamed", title: generated };
    } catch (error) {
      console.warn(`[auto-tab-name] failed for ${agentId}:`, error instanceof Error ? error.message : String(error));
      if (!force && mode === "prompt-only") {
        deferredToTurnAfter.add(agentId);
      }
      return {
        status: "failed",
        title: null,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      inFlight.delete(agentId);
      const completed = turnCompletedWhileInFlight.get(agentId);
      if (completed) {
        turnCompletedWhileInFlight.delete(agentId);
        if (enabled && !aborted.value && !force && mode === "prompt-only" && deferredToTurnAfter.has(agentId)) {
          void runAutoRename({
            paseo: completed.paseo,
            agentId,
            provider: completed.provider,
            cwd: completed.cwd,
            mode: "exchange",
            force: false,
          });
        }
      }
    }
  }

  server.handle(autoTabNameRenameRpc, async ({ agentId }, { paseo }) => {
    if (!enabled) {
      return { status: "skipped" as const, title: null, reason: "Auto tab name is disabled" };
    }
    const refreshed = await paseo.agents
      .ref(agentId)
      .refresh()
      .catch(() => null);
    if (!refreshed?.agent) {
      return { status: "failed" as const, title: null, reason: "Agent not found" };
    }
    return runAutoRename({
      paseo,
      agentId,
      provider: refreshed.agent.provider,
      cwd: refreshed.agent.cwd,
      mode: "exchange",
      force: true,
    });
  });

  return {
    start() {
      enabled = true;
      aborted.value = false;

      const cleanups = [
        server.addHook("agent.create.before", async ({ request }) => {
          if (!enabled) return;
          if (isHelperAgent(request.metadata)) return;
          const hasExplicitTitle = typeof request.config.title === "string" && request.config.title.trim().length > 0;
          const existingState = getTabNameState(request.metadata);
          if (existingState) return;
          return {
            ...request,
            metadata: {
              ...(request.metadata ?? {}),
              [AUTO_TAB_NAME_METADATA_KEY]: hasExplicitTitle ? "skipped" : "pending",
            },
          };
        }),

        server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
          if (!enabled) return;
          if (agent.background || agent.parentAgentId || isHelperAgent(agent.metadata)) return;
          const state = getTabNameState(agent.metadata);
          if (state === "done" || state === "skipped") return;
          if (inFlight.has(agent.id)) return;

          void runAutoRename({
            paseo,
            agentId: agent.id,
            provider: agent.provider,
            cwd: agent.cwd,
            mode: "prompt-only",
            force: false,
          });
        }),

        server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
          if (!enabled) return;
          if (agent.background || agent.parentAgentId || isHelperAgent(agent.metadata)) return;
          if (outcome.kind !== "completed") return;
          const state = getTabNameState(agent.metadata);
          if (state === "done" || state === "skipped") {
            deferredToTurnAfter.delete(agent.id);
            turnCompletedWhileInFlight.delete(agent.id);
            return;
          }
          if (inFlight.has(agent.id)) {
            turnCompletedWhileInFlight.set(agent.id, {
              paseo,
              provider: agent.provider,
              cwd: agent.cwd,
            });
            return;
          }
          if (!deferredToTurnAfter.has(agent.id) && state !== "pending") return;

          void runAutoRename({
            paseo,
            agentId: agent.id,
            provider: agent.provider,
            cwd: agent.cwd,
            mode: "exchange",
            force: false,
          });
        }),

        server.addHook("agent.close.after", async ({ agent }) => {
          deferredToTurnAfter.delete(agent.id);
          turnCompletedWhileInFlight.delete(agent.id);
        }),

        server.addHook("agent.archive.after", async ({ agent }) => {
          deferredToTurnAfter.delete(agent.id);
          turnCompletedWhileInFlight.delete(agent.id);
        }),
      ];

      return () => {
        enabled = false;
        for (const stop of cleanups) stop();
        deferredToTurnAfter.clear();
        turnCompletedWhileInFlight.clear();
        void closeLocalConnection();
      };
    },

    async shutdown() {
      enabled = false;
      aborted.value = true;
      deferredToTurnAfter.clear();
      turnCompletedWhileInFlight.clear();
      await closeLocalConnection();
    },
  };
}
