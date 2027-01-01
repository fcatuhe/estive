import { Icon, Modal as PluginModal, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { Modal, Pressable, type PressableStateCallbackType, ScrollView, Text, View } from "react-native";
import type { UsageDisplayAs } from "../../shared/usage-pace/preferences.ts";
import type { UsageEntry } from "../../shared/usage-pace/usage.ts";
import { UsageCard } from "./card.tsx";
import { Card, CloseButton, OutlineButton, SegmentedControl, ToolbarButton, UsageSourceIcon } from "./chrome.tsx";
import { type UsageDisplay, useUsageDisplay } from "./display.ts";
import { formatUsageSourceName } from "./format.ts";
import { hasHostChoice, hostLabelOf, type UsageHost, type UsageHostSelection, useUsageHostSelection } from "./hosts.ts";
import { errorMessage, type UsageView } from "./model.ts";
import { useHostUsage, useUsageSetting } from "./queries.ts";
import { UsageSurfaceProvider, useSurface } from "./surface.tsx";

const DISPLAY_AS_OPTIONS: { label: string; value: UsageDisplayAs }[] = [
  { label: "Used", value: "used" },
  { label: "Remaining", value: "remaining" },
];

type OptionsPage = "root" | "host" | "sources";
type HoverState = PressableStateCallbackType & { hovered?: boolean };

/**
 * Usage over the current screen: a dialog on wide layouts, a bottom sheet on compact ones.
 * Shows the selected host's reports with pins, and Refresh all and Settings in its title row.
 * With more than one connected host, the host shown appears as a subtitle and can be picked in Settings.
 */
export function UsageModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const surface = useSurface();
  const { display } = useUsageDisplay([]);
  const { serverId, connectedHosts, onSelect } = useUsageHostSelection(display.serverId, display.setServerId);

  if (surface.compact) {
    return (
      <UsageSheet open={open} onClose={onClose}>
        {serverId ? (
          <HostUsageSheetBody serverId={serverId} hosts={connectedHosts} onSelectHost={onSelect} />
        ) : (
          <UsageMessage text="No connected hosts" />
        )}
      </UsageSheet>
    );
  }
  return (
    <Modal transparent visible={open} animationType="fade" onRequestClose={onClose}>
      <UsageSurfaceProvider value={surface}>
        {serverId ? (
          <HostUsageDialog serverId={serverId} hosts={connectedHosts} onSelectHost={onSelect} onClose={onClose} />
        ) : (
          <UsageDialogFrame onClose={onClose}>
            <UsageMessage text="No connected hosts" />
          </UsageDialogFrame>
        )}
      </UsageSurfaceProvider>
    </Modal>
  );
}

function UsageDialogFrame({
  onClose,
  subtitle,
  controls,
  backdropDismissOptions,
  children,
}: {
  onClose: () => void;
  subtitle?: string;
  controls?: ReactNode;
  backdropDismissOptions?: () => void;
  children: ReactNode;
}) {
  const { colors } = useSurface();
  return (
    <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.55)", justifyContent: "center", alignItems: "center", padding: 24 }}>
      <Pressable accessibilityLabel="Dismiss" style={absoluteFill} onPress={onClose} />
      <View
        role="dialog"
        aria-modal
        style={{
          width: "100%",
          maxWidth: 640,
          maxHeight: "85%",
          flexShrink: 1,
          minHeight: 0,
          backgroundColor: colors.surface0,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.surface2,
        }}
      >
        {backdropDismissOptions ? (
          <Pressable accessibilityLabel="Close settings" style={[absoluteFill, { zIndex: 1 }]} onPress={backdropDismissOptions} />
        ) : null}
        <View style={{ borderBottomWidth: 1, borderBottomColor: colors.surface2, zIndex: 2 }}>
          <View style={{ paddingHorizontal: 24, paddingVertical: 16, flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontSize: 14, fontWeight: "500", color: colors.foreground }} numberOfLines={1}>
                Usage
              </Text>
              {subtitle ? (
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }} numberOfLines={1}>
                  {subtitle}
                </Text>
              ) : null}
            </View>
            {controls}
            <CloseButton onPress={onClose} />
          </View>
        </View>
        <ScrollView style={{ flexShrink: 1, minHeight: 0 }} contentContainerStyle={{ padding: 24, gap: 16 }}>
          {children}
        </ScrollView>
      </View>
    </View>
  );
}

// INFO: fc 11nov26 the plugin Modal takes no title-row actions, so wide layouts draw Paseo's AdaptiveModalSheet dialog themselves
function HostUsageDialog({
  serverId,
  hosts,
  onSelectHost,
  onClose,
}: {
  serverId: string;
  hosts: UsageHost[];
  onSelectHost: (serverId: string) => void;
  onClose: () => void;
}) {
  const hostSelection = useMemo<UsageHostSelection>(() => ({ hosts, serverId, onSelect: onSelectHost }), [hosts, onSelectHost, serverId]);
  const usage = useModalUsage(serverId);
  const subtitle = hasHostChoice(hostSelection) ? hostLabelOf(hosts, serverId) : undefined;
  return (
    <UsageDialogFrame
      onClose={onClose}
      subtitle={subtitle}
      backdropDismissOptions={usage.optionsOpen ? usage.closeOptions : undefined}
      controls={<UsageControls key={serverId} serverId={serverId} usage={usage} hostSelection={hostSelection} />}
    >
      <View key={serverId} style={{ gap: 16 }}>
        <UsageModalBody serverId={serverId} usage={usage} />
      </View>
    </UsageDialogFrame>
  );
}

function UsageSheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const surface = useSurface();
  const onOpenChange = useCallback((next: boolean) => (next ? undefined : onClose()), [onClose]);
  return (
    <PluginModal title="Usage" open={open} onOpenChange={onOpenChange}>
      <PluginModal.Content>
        <UsageSurfaceProvider value={surface}>{children}</UsageSurfaceProvider>
      </PluginModal.Content>
    </PluginModal>
  );
}

function HostUsageSheetBody({
  serverId,
  hosts,
  onSelectHost,
}: {
  serverId: string;
  hosts: UsageHost[];
  onSelectHost: (serverId: string) => void;
}) {
  const { colors } = useSurface();
  const hostSelection = useMemo<UsageHostSelection>(() => ({ hosts, serverId, onSelect: onSelectHost }), [hosts, onSelectHost, serverId]);
  const usage = useModalUsage(serverId);
  const subtitle = hasHostChoice(hostSelection) ? hostLabelOf(hosts, serverId) : undefined;
  return (
    <View style={{ gap: 16 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, zIndex: 2 }}>
        <Text style={{ flex: 1, minWidth: 0, fontSize: 12, color: colors.foregroundMuted }} numberOfLines={1}>
          {subtitle ?? null}
        </Text>
        <UsageControls key={serverId} serverId={serverId} usage={usage} hostSelection={hostSelection} />
      </View>
      <View key={serverId} style={{ gap: 16 }}>
        <UsageModalBody serverId={serverId} usage={usage} />
      </View>
    </View>
  );
}

type ModalUsage = ReturnType<typeof useModalUsage>;

function useModalUsage(serverId: string) {
  const { view, refresh, isConnected } = useHostUsage(serverId);
  const reports = view.kind === "ready" ? view.reports : [];
  const { display } = useUsageDisplay(reports);
  const [optionsPage, setOptionsPage] = useState<OptionsPage | null>(null);
  const optionsOpen = optionsPage !== null;
  const toggleOptions = useCallback(() => setOptionsPage((page) => (page === null ? "root" : null)), []);
  const closeOptions = useCallback(() => setOptionsPage(null), []);
  const openSources = useCallback(() => setOptionsPage("sources"), []);
  return { view, reports, refresh, isConnected, display, optionsOpen, optionsPage, setOptionsPage, toggleOptions, closeOptions, openSources };
}

/** Refresh all and the Settings cog, whose options drop down under it. */
function UsageControls({
  serverId,
  usage,
  hostSelection,
}: {
  serverId: string;
  usage: ModalUsage;
  hostSelection: UsageHostSelection;
}) {
  const { view, reports, refresh, isConnected, display, optionsOpen, optionsPage, setOptionsPage, toggleOptions, closeOptions } = usage;
  const busy = view.kind === "loading" || (view.kind === "ready" && view.isRefreshing);
  return (
    <View style={{ flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
      {view.kind === "off" || view.kind === "unavailable" ? null : (
        <ToolbarButton label="Refresh all" icon="RotateCw" busy={busy} disabled={!isConnected} onPress={refresh} />
      )}
      <View>
        <ToolbarButton label="Settings" icon="Settings" selected={optionsOpen} onPress={toggleOptions} />
        {optionsPage ? (
          <OptionsMenu>
            <UsageOptions
              serverId={serverId}
              hostSelection={hostSelection}
              reports={reports}
              display={display}
              page={optionsPage}
              onNavigate={setOptionsPage}
              onClose={closeOptions}
            />
          </OptionsMenu>
        ) : null}
      </View>
    </View>
  );
}

/** Paseo's dropdown surface, 340 points wide, aligned to the end of its trigger. */
function OptionsMenu({ children }: { children: ReactNode }) {
  const { colors, compact } = useSurface();
  return (
    <View
      style={{
        position: "absolute",
        top: "100%",
        right: 0,
        marginTop: 4,
        width: compact ? 300 : 340,
        maxHeight: 380,
        zIndex: 10,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        overflow: "hidden",
        shadowColor: "rgba(0, 0, 0, 0.20)",
        shadowOffset: { width: 0, height: 4 },
        shadowRadius: 8,
        elevation: 8,
      }}
    >
      <ScrollView>{children}</ScrollView>
    </View>
  );
}

/** The shared usage preferences: host picker, source visibility/order, check usage, and percentages. */
function UsageOptions({
  serverId,
  hostSelection,
  reports,
  display,
  page,
  onNavigate,
  onClose,
}: {
  serverId: string;
  hostSelection: UsageHostSelection;
  reports: readonly UsageEntry[];
  display: UsageDisplay;
  page: OptionsPage;
  onNavigate: (page: OptionsPage) => void;
  onClose: () => void;
}) {
  const { colors } = useSurface();
  const setting = useUsageSetting(serverId);
  const hostChoice = hasHostChoice(hostSelection) ? hostSelection : null;
  const hostLabel = hostLabelOf(hostSelection.hosts, serverId);
  const arrangedReports = useMemo(() => display.arrange(reports), [display, reports]);
  const shownCount = useMemo(() => arrangedReports.filter((entry) => display.isCardOn(entry)).length, [arrangedReports, display]);

  if (page === "host" && hostChoice) {
    return (
      <View>
        <MenuPageHeader title="Host" onBack={() => onNavigate("root")} />
        {hostChoice.hosts.map((host) => {
          const selected = host.serverId === hostChoice.serverId;
          return (
            <MenuRow
              key={host.serverId}
              leading={<Icon name="Server" size={14} color={colors.foregroundMuted} />}
              label={host.label}
              trailing={selected ? <Icon name="Check" size={14} color={colors.foreground} /> : null}
              onPress={() => {
                hostChoice.onSelect(host.serverId);
                onClose();
              }}
            />
          );
        })}
      </View>
    );
  }

  if (page === "sources") {
    const allIds = arrangedReports.map((entry) => entry.id);
    return (
      <View>
        <MenuPageHeader title="Sources" onBack={() => onNavigate("root")} />
        {arrangedReports.map((entry, index) => {
          const on = display.isCardOn(entry);
          const description = [entry.account.label, !on && entry.defaultEnabled === false ? "Provider inactive" : null]
            .filter(Boolean)
            .join(" · ");
          return (
            <SourceRow
              key={entry.id}
              entry={entry}
              on={on}
              description={description || undefined}
              canMoveUp={index > 0}
              canMoveDown={index < arrangedReports.length - 1}
              onToggle={() => display.setCardOn(entry.id, !on)}
              onMoveUp={() => display.moveCard(allIds, entry.id, -1)}
              onMoveDown={() => display.moveCard(allIds, entry.id, 1)}
            />
          );
        })}
      </View>
    );
  }

  const hasSubTriggers = Boolean(hostChoice || arrangedReports.length > 0);
  return (
    <View>
      {hostChoice ? (
        <MenuSubTrigger label="Host" value={hostLabel} onPress={() => onNavigate("host")} />
      ) : null}
      {arrangedReports.length > 0 ? (
        <MenuSubTrigger label="Sources" value={`${shownCount} of ${arrangedReports.length}`} onPress={() => onNavigate("sources")} />
      ) : null}
      <View style={hasSubTriggers ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
        {setting.error ? <Text style={{ color: colors.statusDanger, fontSize: 12, padding: 16 }}>{errorMessage(setting.error)}</Text> : null}
        <SettingsSwitch
          label="Check usage"
          hint={`Applies to ${hostLabel} on every device`}
          disabled={!setting.ready}
          value={setting.enabled}
          onValueChange={setting.setEnabled}
        />
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: colors.border,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            padding: 16,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 14 }}>Percentages</Text>
          <SegmentedControl options={DISPLAY_AS_OPTIONS} value={display.displayAs} onValueChange={display.setDisplayAs} />
        </View>
      </View>
    </View>
  );
}

function MenuPageHeader({ title, onBack }: { title: string; onBack: () => void }) {
  const { colors } = useSurface();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Back from ${title}`}
      onPress={onBack}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: hovered ? colors.surface2 : "transparent",
      })}
    >
      <Icon name="ChevronLeft" size={14} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>{title}</Text>
    </Pressable>
  );
}

function MenuSubTrigger({ label, value, onPress }: { label: string; value: string; onPress: () => void }) {
  const { colors } = useSurface();
  return (
    <MenuRow
      label={label}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 13 }} numberOfLines={1}>
            {value}
          </Text>
          <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
        </View>
      }
      onPress={onPress}
    />
  );
}

function MenuRow({
  leading,
  label,
  trailing,
  onPress,
}: {
  leading?: ReactNode;
  label: string;
  trailing?: ReactNode;
  onPress: () => void;
}) {
  const { colors } = useSurface();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 10,
        backgroundColor: hovered ? colors.surface2 : "transparent",
      })}
    >
      {leading}
      <Text style={{ flex: 1, color: colors.foreground, fontSize: 14 }} numberOfLines={1}>
        {label}
      </Text>
      {trailing}
    </Pressable>
  );
}

function SourceRow({
  entry,
  on,
  description,
  canMoveUp,
  canMoveDown,
  onToggle,
  onMoveUp,
  onMoveDown,
}: {
  entry: UsageEntry;
  on: boolean;
  description?: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onToggle: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
}) {
  const { colors } = useSurface();
  const sourceName = formatUsageSourceName(entry);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingRight: 8 }}>
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: on }}
        onPress={onToggle}
        style={({ hovered }: HoverState) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 10,
          backgroundColor: hovered ? colors.surface2 : "transparent",
        })}
      >
        <View
          style={{
            width: 16,
            height: 16,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: on ? colors.accent : colors.border,
            backgroundColor: on ? colors.accent : "transparent",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {on ? <Icon name="Check" size={11} color={colors.surface0} /> : null}
        </View>
        <UsageSourceIcon svg={entry.icon ?? null} size={14} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.foreground, fontSize: 13 }} numberOfLines={1}>
            {sourceName}
          </Text>
          {description ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }} numberOfLines={1}>
              {description}
            </Text>
          ) : null}
        </View>
      </Pressable>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        <ToolbarButton label={`Move ${sourceName} up`} icon="ChevronUp" disabled={!canMoveUp} onPress={onMoveUp} />
        <ToolbarButton label={`Move ${sourceName} down`} icon="ChevronDown" disabled={!canMoveDown} onPress={onMoveDown} />
      </View>
    </View>
  );
}

function UsageModalBody({ serverId, usage }: { serverId: string; usage: ModalUsage }) {
  const { colors } = useSurface();
  const { view, display, refresh, isConnected, openSources } = usage;
  return (
    <>
      {display.error ? <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{display.error}</Text> : null}
      <UsageBody serverId={serverId} view={view} display={display} isConnected={isConnected} onRefresh={refresh} onOpenSources={openSources} />
    </>
  );
}

/** What a host's usage view shows: its reports, or why there are none. */
function UsageBody({
  serverId,
  view,
  display,
  isConnected,
  onRefresh,
  onOpenSources,
}: {
  serverId: string;
  view: UsageView;
  display: UsageDisplay;
  isConnected: boolean;
  onRefresh: () => void;
  onOpenSources: () => void;
}) {
  const { colors } = useSurface();
  const setting = useUsageSetting(serverId);
  const visibleReports = useMemo(
    () => (view.kind === "ready" ? display.arrange(view.reports).filter((entry) => display.isCardOn(entry)) : []),
    [display, view],
  );

  if (view.kind === "off") {
    return (
      <View style={{ gap: 12 }}>
        <UsageMessage text={view.message} />
        {setting.error ? <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{errorMessage(setting.error)}</Text> : null}
        <OutlineButton label="Turn on" onPress={setting.turnOn} />
      </View>
    );
  }
  if (view.kind === "unavailable") return <UsageMessage text={view.message} />;
  if (view.kind === "loading") return <UsageMessage text="Loading usage..." />;
  if (view.kind === "error") {
    return (
      <Card style={{ padding: 16, gap: 8, borderColor: colors.statusDanger }}>
        <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "500" }}>Unable to load usage</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{view.message}</Text>
        <OutlineButton label="Try again" onPress={onRefresh} />
      </Card>
    );
  }
  if (view.reports.length === 0) return <UsageMessage text="No usage data" />;
  if (visibleReports.length === 0) {
    return (
      <Card style={{ padding: 16, gap: 12, alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>No usage sources shown</Text>
        <OutlineButton label="Choose sources" onPress={onOpenSources} />
      </Card>
    );
  }
  return (
    <View style={{ gap: 12 }}>
      {view.refreshFailed ? <Text style={{ color: colors.statusDanger, fontSize: 12 }}>Unable to refresh usage</Text> : null}
      {visibleReports.map((entry) => (
        <Card key={entry.id}>
          <UsageCard serverId={serverId} entry={entry} display={display} isConnected={isConnected} />
        </Card>
      ))}
    </View>
  );
}

function UsageMessage({ text }: { text: string }) {
  const { colors } = useSurface();
  return (
    <Card style={{ padding: 16, alignItems: "center" }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>{text}</Text>
    </Card>
  );
}

const absoluteFill = { position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0 };
