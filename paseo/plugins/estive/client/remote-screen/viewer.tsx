import { type PluginSurfaceProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { copyText, HtmlFrame, type HtmlFrameHandle, Icon, Loading, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  concatUint8Arrays,
  DEFAULT_REMOTE_DISPLAY,
  encodeSessionBytes,
  remoteScreenActionRpc,
  remoteScreenSendRpc,
  remoteScreenStatusRpc,
  remoteScreenStream,
} from "../../shared/remote-screen/contracts.ts";
import { EstiveButton, getEstiveInputStyle } from "../ui.tsx";
import { base64ToBytes, bytesToBase64 } from "./base64.ts";
import { buildRemoteScreenViewerHtml } from "./viewer-html.ts";

function makeSessionId(): string {
  return `rs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

type ConnectionState = "connecting" | "live" | "disconnected" | "error";

interface ViewerMessage {
  type?: string;
  b64?: string;
  clean?: boolean;
  name?: string;
  message?: string;
  text?: string;
}

export function RemoteScreenViewer({
  theme,
  host,
  layout,
  display = DEFAULT_REMOTE_DISPLAY,
  onOpenFullScreen,
  onTitleChange,
}: {
  theme: PluginSurfaceProps["theme"];
  host: PluginSurfaceProps["host"];
  layout: PluginSurfaceProps["layout"];
  display?: string;
  onOpenFullScreen?: () => void;
  onTitleChange?: (title: string | null) => void;
}) {
  const fetchStatus = useRpc(remoteScreenStatusRpc);
  const runAction = useRpc(remoteScreenActionRpc);
  const sendBytes = useRpc(remoteScreenSendRpc);
  const toast = useToast();

  const [connectNonce, setConnectNonce] = useState(0);
  const [viewOnly, setViewOnly] = useState(false);
  const [scaleToFit, setScaleToFit] = useState(true);
  const [connState, setConnState] = useState<ConnectionState>("connecting");
  const [statusMessage, setStatusMessage] = useState<string>(`Connecting to ${display}…`);
  const [desktopName, setDesktopName] = useState<string>("");
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteDraft, setPasteDraft] = useState("");
  const [maskPaste, setMaskPaste] = useState(false);
  const [remoteClipboard, setRemoteClipboard] = useState<string | null>(null);

  const sessionId = useMemo(() => makeSessionId(), [connectNonce, display]);

  const frameRef = useRef<HtmlFrameHandle>(null);
  const viewerReadyRef = useRef(false);
  const streamConnectedRef = useRef(false);
  const vncOpenedRef = useRef(false);
  const rxQueueRef = useRef<string[]>([]);
  const txQueueRef = useRef<Uint8Array[]>([]);
  const txFlushingRef = useRef(false);
  const sessionIdRef = useRef(sessionId);
  const viewOnlyRef = useRef(viewOnly);
  const scaleRef = useRef(scaleToFit);

  sessionIdRef.current = sessionId;
  viewOnlyRef.current = viewOnly;
  scaleRef.current = scaleToFit;

  const statusQuery = useQuery({
    queryKey: ["estive", "remote-screen", "status", host.id, display],
    queryFn: () => fetchStatus({ display }),
    refetchInterval: 10_000,
  });

  const actionMutation = useMutation({
    mutationFn: (action: "ensure-display" | "launch-browser" | "restart-vnc") => runAction({ action, display }),
    onSuccess: (res, action) => {
      setActionMessage(res.message);
      void statusQuery.refetch();
      if (res.ok && (action === "ensure-display" || action === "restart-vnc")) {
        setConnectNonce((n) => n + 1);
      }
    },
    onError: (err) => {
      setActionMessage(err instanceof Error ? err.message : String(err));
    },
  });

  const html = useMemo(() => buildRemoteScreenViewerHtml(theme.colors.surface0), [theme.colors.surface0]);

  const flushInbound = useCallback(() => {
    const frame = frameRef.current;
    if (!frame || !viewerReadyRef.current || !streamConnectedRef.current) return;
    if (!vncOpenedRef.current) {
      vncOpenedRef.current = true;
      frame.postMessage({ type: "vnc.open", viewOnly: viewOnlyRef.current, scale: scaleRef.current });
    }
    if (rxQueueRef.current.length > 0) {
      const batch = rxQueueRef.current.splice(0, rxQueueRef.current.length);
      for (const b64 of batch) {
        frame.postMessage({ type: "vnc.rx", b64 });
      }
    }
  }, []);

  const flushOutbound = useCallback(async () => {
    if (txFlushingRef.current) return;
    txFlushingRef.current = true;
    try {
      while (txQueueRef.current.length > 0) {
        const merged = concatUint8Arrays(txQueueRef.current.splice(0, txQueueRef.current.length));
        if (merged.byteLength === 0) continue;
        await sendBytes(encodeSessionBytes(sessionIdRef.current, merged));
      }
    } catch {
      // Subscription close / error state surfaces disconnect to the user.
    } finally {
      txFlushingRef.current = false;
    }
  }, [sendBytes]);

  useEffect(() => {
    streamConnectedRef.current = false;
    vncOpenedRef.current = false;
    rxQueueRef.current = [];
    txQueueRef.current = [];
    setConnState("connecting");
    setStatusMessage(`Connecting to ${display}…`);
    frameRef.current?.postMessage({ type: "vnc.close" });
  }, [sessionId, display]);

  useEffect(() => {
    if (vncOpenedRef.current) {
      frameRef.current?.postMessage({ type: "vnc.viewOnly", value: viewOnly });
    }
  }, [viewOnly]);

  useEffect(() => {
    if (vncOpenedRef.current) {
      frameRef.current?.postMessage({ type: "vnc.scale", value: scaleToFit });
    }
  }, [scaleToFit]);

  useEffect(() => {
    onTitleChange?.(desktopName ? `Screen · ${desktopName}` : `Screen · ${display}`);
  }, [desktopName, display, onTitleChange]);

  const canSubscribe = statusQuery.data ? statusQuery.data.supported && statusQuery.data.x11vncAvailable : true;

  const subscription = useSubscription(remoteScreenStream, { sessionId, display }, (event) => {
    if (!canSubscribe) return;
    if (event instanceof Uint8Array) {
      const b64 = bytesToBase64(event);
      if (viewerReadyRef.current && vncOpenedRef.current && frameRef.current) {
        frameRef.current.postMessage({ type: "vnc.rx", b64 });
      } else {
        rxQueueRef.current.push(b64);
        flushInbound();
      }
      return;
    }
    if (event.type === "connected") {
      streamConnectedRef.current = true;
      setStatusMessage(`Handshake on ${event.display}…`);
      flushInbound();
    } else if (event.type === "status") {
      setStatusMessage(event.message);
    } else if (event.type === "error") {
      setConnState("error");
      setStatusMessage(event.message);
    }
  });

  useEffect(() => {
    if (subscription.status === "error") {
      setConnState("error");
      setStatusMessage(subscription.error.message);
      frameRef.current?.postMessage({ type: "vnc.close" });
    } else if (subscription.status === "closed") {
      setConnState("disconnected");
      setStatusMessage("VNC stream closed.");
      frameRef.current?.postMessage({ type: "vnc.close" });
    }
  }, [subscription.status, subscription.status === "error" ? subscription.error.message : ""]);

  const handleFrameMessage = useCallback(
    (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const msg = raw as ViewerMessage;
      if (msg.type === "viewer.ready") {
        viewerReadyRef.current = true;
        flushInbound();
      } else if (msg.type === "vnc.tx" && typeof msg.b64 === "string") {
        const bytes = base64ToBytes(msg.b64);
        if (bytes.byteLength > 0) {
          txQueueRef.current.push(bytes);
          void flushOutbound();
        }
      } else if (msg.type === "rfb.connect") {
        setConnState("live");
        setStatusMessage(`${host.label} ${display}`);
      } else if (msg.type === "rfb.disconnect") {
        setConnState("disconnected");
        setStatusMessage(msg.clean ? "Disconnected." : "Connection lost.");
      } else if (msg.type === "rfb.title" && typeof msg.name === "string") {
        setDesktopName(msg.name);
      } else if (msg.type === "rfb.clipboard" && typeof msg.text === "string") {
        setRemoteClipboard(msg.text);
        if (typeof copyText === "function") {
          void copyText(msg.text).catch(() => {});
        }
      } else if (msg.type === "rfb.error" && typeof msg.message === "string") {
        setConnState("error");
        setStatusMessage(msg.message);
      }
    },
    [display, flushInbound, flushOutbound, host.label],
  );

  const submitPaste = useCallback(() => {
    if (!pasteDraft) return;
    frameRef.current?.postMessage({ type: "vnc.paste", text: pasteDraft, triggerShortcut: true });
    setPasteDraft("");
    setPasteOpen(false);
    toast.show("Pasted into screen", { variant: "success" });
  }, [pasteDraft, toast]);

  const copyRemoteClipboard = useCallback(async () => {
    if (!remoteClipboard || typeof copyText !== "function") return;
    try {
      await copyText(remoteClipboard);
      toast.show("Copied from screen", { variant: "success" });
    } catch {
      toast.error("Could not write to device clipboard.");
    }
  }, [remoteClipboard, toast]);

  const status = statusQuery.data;
  const dotColor =
    connState === "live"
      ? theme.colors.statusSuccess
      : connState === "connecting"
        ? theme.colors.statusWarning
        : theme.colors.statusDanger;

  if (!HtmlFrame) {
    return (
      <View style={{ flex: 1, padding: 20, justifyContent: "center", alignItems: "center", backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, textAlign: "center" }}>
          Update Paseo to render the remote screen viewer (HtmlFrame is unavailable in this app version).
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor }} />
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {statusMessage}
          </Text>
          {actionMessage ? (
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {actionMessage}
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          {status && status.supported && !status.browserRunning ? (
            <EstiveButton
              label={actionMutation.isPending ? "Starting…" : "Start Brave"}
              variant="primary"
              disabled={actionMutation.isPending}
              onPress={() => actionMutation.mutate("launch-browser")}
              theme={theme}
            />
          ) : null}
          <ToolbarChip
            label="Paste"
            icon="ClipboardPaste"
            active={pasteOpen}
            onPress={() => setPasteOpen((open) => !open)}
            theme={theme}
          />
          {remoteClipboard ? (
            <ToolbarChip label="Copy" icon="Copy" onPress={() => void copyRemoteClipboard()} theme={theme} />
          ) : null}
          <ToolbarChip
            label={viewOnly ? "View only" : "Interactive"}
            icon={viewOnly ? "Eye" : "MousePointerClick"}
            active={!viewOnly}
            onPress={() => setViewOnly((v) => !v)}
            theme={theme}
          />
          <ToolbarChip
            label={scaleToFit ? "Fit" : "1:1"}
            icon={scaleToFit ? "Minimize2" : "Maximize2"}
            active={scaleToFit}
            onPress={() => setScaleToFit((v) => !v)}
            theme={theme}
          />
          <ToolbarChip
            label="Reconnect"
            icon="RefreshCw"
            onPress={() => {
              setActionMessage(null);
              void statusQuery.refetch();
              setConnectNonce((n) => n + 1);
            }}
            theme={theme}
          />
          {onOpenFullScreen ? (
            <ToolbarChip label="Full screen" icon="Expand" onPress={onOpenFullScreen} theme={theme} />
          ) : null}
        </View>
      </View>

      {pasteOpen ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: layout.compact ? 10 : 12,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <View style={{ flex: 1 }}>
            <TextInput
              value={pasteDraft}
              onChangeText={setPasteDraft}
              onSubmitEditing={submitPaste}
              placeholder="Paste text here (Ctrl+V / Cmd+V), then press Enter…"
              placeholderTextColor={theme.colors.foregroundMuted}
              secureTextEntry={maskPaste}
              autoFocus
              style={getEstiveInputStyle(theme, "surface2")}
            />
          </View>
          <ToolbarChip
            label={maskPaste ? "Hidden" : "Visible"}
            icon={maskPaste ? "EyeOff" : "Eye"}
            onPress={() => setMaskPaste((v) => !v)}
            theme={theme}
          />
          <EstiveButton label="Send" variant="primary" disabled={!pasteDraft} onPress={submitPaste} theme={theme} />
        </View>
      ) : null}

      {status && !status.supported ? (
        <EmptyBanner
          theme={theme}
          title="Linux host required"
          body={`Remote screen streams a Linux Xvfb display via x11vnc. Host ${host.label} is not running Linux.`}
        />
      ) : status && !status.x11vncAvailable ? (
        <EmptyBanner
          theme={theme}
          title="x11vnc is not installed"
          body={`Install x11vnc on ${host.label} (apt install x11vnc or update borde), then press Reconnect.`}
        />
      ) : (
        <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
          <HtmlFrame
            ref={frameRef}
            html={html}
            fill
            scrollEnabled={false}
            onMessage={handleFrameMessage}
            onError={(error) => {
              setConnState("error");
              setStatusMessage(`Viewer error (${error.type}): ${error.message}`);
            }}
          />
          {connState === "connecting" ? (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                top: 12,
                right: 12,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Loading />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{statusMessage}</Text>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

function ToolbarChip({
  label,
  icon,
  active,
  onPress,
  theme,
}: {
  label: string;
  icon: string;
  active?: boolean;
  onPress: () => void;
  theme: PluginSurfaceProps["theme"];
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
      })}
    >
      <Icon name={icon} size={13} color={active ? theme.colors.accent : theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

function EmptyBanner({
  theme,
  title,
  body,
}: {
  theme: PluginSurfaceProps["theme"];
  title: string;
  body: string;
}) {
  return (
    <View style={{ flex: 1, padding: 24, gap: 8, justifyContent: "center", alignItems: "center" }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>
        {title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center", maxWidth: 420 }}>
        {body}
      </Text>
    </View>
  );
}
