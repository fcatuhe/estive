import type { PluginClientContext } from "@getpaseo/plugin/client";
import { TokenRateChatFooter } from "./footer.tsx";
import { TokenRateTimelineRow } from "./timeline-row.tsx";
import { TOKEN_RATE_TIMELINE_KIND, TOKEN_RATE_TIMELINE_VERSION, timelineRowSchema } from "../../shared/token-rate/rate.ts";

export default function contribute(client: PluginClientContext) {
  const stopTimeline = client.addTimelineRenderer({
    kind: TOKEN_RATE_TIMELINE_KIND,
    version: TOKEN_RATE_TIMELINE_VERSION,
    schema: timelineRowSchema,
    Component: TokenRateTimelineRow,
  });

  if (!client.addChatFooterItem) return stopTimeline;

  const stopFooter = client.addChatFooterItem({
    id: "token-rate-live",
    Component: TokenRateChatFooter,
  });

  return () => {
    stopFooter();
    stopTimeline();
  };
}
