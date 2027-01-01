import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const AUTO_TAB_NAME_METADATA_KEY = "estive.autoTabName";
export const AUTO_TAB_NAME_HELPER_KEY = "estive.autoTabNameHelper";

export type AutoTabNameState = "pending" | "done" | "skipped";

export const autoTabNameRenameRpc = defineRpc({
  name: "auto-tab-name.rename",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    status: z.enum(["renamed", "skipped", "failed"]),
    title: z.string().nullable(),
    reason: z.string().optional(),
  }),
});
