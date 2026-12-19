import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const agentPolicyBylineSchema = z.object({
  agent: z.string().default(""),
  human: z.string().default(""),
  emoji: z.string().default(""),
  url: z.string().default(""),
});

export type AgentPolicyBylineConfig = z.infer<typeof agentPolicyBylineSchema>;

export const DEFAULT_AGENT_POLICY_BYLINE: AgentPolicyBylineConfig = agentPolicyBylineSchema.parse({});

export const agentPolicySettingsSchema = z.object({
  writing: z.boolean().default(true),
  git: z.boolean().default(true),
  rails: z.boolean().default(true),
  byline: z.boolean().default(false),
  bylineConfig: agentPolicyBylineSchema.default(() => ({ ...DEFAULT_AGENT_POLICY_BYLINE })),
});

export type AgentPolicySettings = z.infer<typeof agentPolicySettingsSchema>;

export const DEFAULT_AGENT_POLICY_SETTINGS: AgentPolicySettings = agentPolicySettingsSchema.parse({});

export const agentPolicySettings = defineSettings({
  id: "agent-policy",
  scope: "host",
  version: 1,
  schema: agentPolicySettingsSchema,
});

export interface AgentPolicyItemMeta {
  key: "writing" | "git" | "rails" | "byline";
  label: string;
  hint: string;
}

export const AGENT_POLICY_ITEMS: readonly AgentPolicyItemMeta[] = [
  {
    key: "writing",
    label: "Writing",
    hint: "Plain English, ASCII punctuation, concise replies, and minimal code comments",
  },
  {
    key: "git",
    label: "Git",
    hint: "Commit/push permission, baseline staging, and Conventional Commits (auto when .git exists)",
  },
  {
    key: "rails",
    label: "Rails",
    hint: "Rich models, CRUD controllers, Minitest/fixtures, Propshaft/Importmap, and vanilla CSS (auto for Rails apps)",
  },
  {
    key: "byline",
    label: "Byline",
    hint: "Opening attribution on outbound messages sent to people other than the session owner",
  },
];

export interface BylineFormats {
  Slack: string;
  Markdown: string;
  "HTML mail": string;
  "plain text": string;
}

export function validateBylineConfig(config: AgentPolicyBylineConfig): string | null {
  const agent = config.agent.trim();
  const human = config.human.trim();
  const url = config.url.trim();
  if (!agent || !human) {
    return "Byline needs both Agent and Human names.";
  }
  if (url && !/^https:\/\/\S+$/.test(url)) {
    return "Byline URL must start with https:// and contain no spaces.";
  }
  return null;
}

export function formatBylineFormats(config: AgentPolicyBylineConfig): BylineFormats | null {
  if (validateBylineConfig(config) !== null) return null;
  const agent = config.agent.trim();
  const human = config.human.trim();
  const emoji = config.emoji.trim();
  const url = config.url.trim();
  const line = (name: string) => `${emoji ? `${emoji} ` : ""}${name} writing for ${human}.`;
  return {
    Slack: `_${line(url ? `<${url}|${agent}>` : agent)}_`,
    Markdown: `_${line(url ? `[${agent}](${url})` : agent)}_`,
    "HTML mail": `<i>${line(url ? `<a href="${url}">${agent}</a>` : agent)}</i>`,
    "plain text": line(agent),
  };
}
