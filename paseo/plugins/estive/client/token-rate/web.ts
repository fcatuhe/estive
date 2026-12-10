import { Platform } from "react-native";

interface DomElement {
  id: string;
  tagName: string;
  isConnected: boolean;
  textContent: string | null;
  title: string;
  parentElement: DomElement | null;
  firstElementChild: DomElement | null;
  nextElementSibling: DomElement | null;
  style: Record<string, string>;
  setAttribute(name: string, value: string): void;
  matches(selector: string): boolean;
  closest(selector: string): DomElement | null;
  querySelector(selector: string): DomElement | null;
  appendChild(child: DomElement): DomElement;
  insertBefore(child: DomElement, reference: DomElement | null): DomElement;
  remove(): void;
}

interface DomDocument {
  body: DomElement | null;
  getElementById(id: string): DomElement | null;
  createElement(tag: string): DomElement;
}

interface DomObserver {
  observe(target: DomElement, options: { childList: boolean; subtree: boolean }): void;
  disconnect(): void;
}

interface ComputedStyle {
  columnGap?: string;
  gap?: string;
}

interface WebGlobals {
  document?: DomDocument;
  MutationObserver?: new (callback: () => void) => DomObserver;
  getComputedStyle?: (el: DomElement) => ComputedStyle;
}

const LIVE_ATTR = "data-token-rate-live";
const DONE_ATTR = "data-token-rate-done";
const SPACE_PX = 4;

interface LiveMount {
  text: string | null;
  tooltip: string;
  badge: DomElement | null;
  row: DomElement | null;
  elapsed: DomElement | null;
  observer: DomObserver | null;
  observedRoot: DomElement | null;
}

interface DoneMount {
  summary: string;
  details: string;
  badge: DomElement | null;
  observer: DomObserver | null;
}

const liveMounts = new Map<string, LiveMount>();
const doneMounts = new Map<string, DoneMount>();

function getWebGlobals(): WebGlobals | null {
  if (Platform.OS !== "web") return null;
  const g = globalThis as unknown as WebGlobals;
  if (!g.document) return null;
  return g;
}

function styleBadge(badge: DomElement): void {
  badge.style.color = "var(--colors-foreground-muted, currentColor)";
  badge.style.fontSize = "13px";
  badge.style.lineHeight = "24px";
  badge.style.fontVariantNumeric = "tabular-nums";
  badge.style.whiteSpace = "nowrap";
  badge.style.userSelect = "none";
  badge.style.flexShrink = "0";
}

function alignTrailingDotGap(badge: DomElement, container: DomElement, g: WebGlobals): void {
  const computed = g.getComputedStyle?.(container);
  const raw = computed?.columnGap || computed?.gap || "";
  const gap = Number.parseFloat(raw);
  badge.style.marginRight = Number.isFinite(gap) && gap > SPACE_PX ? `${SPACE_PX - gap}px` : "0px";
}

function findChatContainer(anchor: DomElement, body: DomElement | null): DomElement | null {
  const footerHost = anchor.closest('[data-testid="plugin-chat-footer-items"]');
  if (footerHost?.parentElement && footerHost.parentElement !== body) {
    return footerHost.parentElement;
  }
  const scroll = anchor.closest('[data-testid="agent-chat-scroll"]');
  if (scroll && scroll !== body) return scroll;

  let node = anchor.parentElement;
  for (let depth = 0; depth < 8 && node && node !== body; depth += 1) {
    if (node.querySelector('[data-testid="turn-footer"]')) {
      return node;
    }
    node = node.parentElement;
  }
  return anchor.parentElement?.parentElement ?? anchor.parentElement;
}

function findNextTurnFooter(anchor: DomElement, body: DomElement | null): DomElement | null {
  let cursor: DomElement | null = anchor;
  for (let depth = 0; depth < 12 && cursor && cursor !== body; depth += 1) {
    let sibling = cursor.nextElementSibling;
    while (sibling) {
      if (sibling.matches('[data-testid="turn-footer"]') || sibling.querySelector('[data-testid="turn-footer"]')) {
        const footer = sibling.matches('[data-testid="turn-footer"]') ? sibling : sibling.querySelector('[data-testid="turn-footer"]');
        if (footer && !footer.querySelector('[data-testid="turn-working-indicator"]')) {
          return footer;
        }
      }
      if (
        sibling.matches('[data-testid="user-message-trailing-row"]') ||
        sibling.querySelector('[data-testid="user-message-trailing-row"]')
      ) {
        return null;
      }
      sibling = sibling.nextElementSibling;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

function applyLiveMount(anchorId: string, state: LiveMount, g: WebGlobals): void {
  const doc = g.document;
  if (!doc) return;

  if (!state.text) {
    state.badge?.remove();
    state.badge = null;
    state.row = null;
    state.elapsed = null;
    state.observer?.disconnect();
    state.observer = null;
    state.observedRoot = null;
    return;
  }

  if (state.badge?.isConnected && state.row?.isConnected && (!state.elapsed || state.badge.nextElementSibling === state.elapsed)) {
    const label = state.elapsed ? `${state.text} ·` : state.text;
    if (state.badge.textContent !== label) state.badge.textContent = label;
    if (state.badge.title !== state.tooltip) state.badge.title = state.tooltip;
    return;
  }

  const anchor = doc.getElementById(anchorId);
  if (!anchor) return;

  const root = findChatContainer(anchor, doc.body);
  if (!root) return;

  if (state.observedRoot !== root) {
    state.observer?.disconnect();
    state.observer = null;
    state.observedRoot = root;
    if (g.MutationObserver) {
      const obs = new g.MutationObserver(() => {
        const current = liveMounts.get(anchorId);
        if (!current) return;
        if (
          current.badge?.isConnected &&
          current.row?.isConnected &&
          (!current.elapsed || current.badge.nextElementSibling === current.elapsed)
        ) {
          return;
        }
        applyLiveMount(anchorId, current, g);
      });
      obs.observe(root, { childList: true, subtree: true });
      state.observer = obs;
    }
  }

  const indicator = root.querySelector('[data-testid="turn-working-indicator"]');
  if (!indicator) return;
  const elapsed = indicator.querySelector('[data-testid="turn-working-elapsed"]');
  const row = elapsed?.parentElement ?? indicator.firstElementChild ?? indicator;

  const existing = indicator.querySelector(`[${LIVE_ATTR}="${anchorId}"]`);
  let badge = existing ?? state.badge;
  if (!badge) {
    badge = doc.createElement("span");
    badge.setAttribute(LIVE_ATTR, anchorId);
    styleBadge(badge);
  }

  const label = elapsed ? `${state.text} ·` : state.text;
  if (badge.textContent !== label) badge.textContent = label;
  if (badge.title !== state.tooltip) badge.title = state.tooltip;

  if (elapsed) {
    if (badge.parentElement !== row || badge.nextElementSibling !== elapsed) {
      alignTrailingDotGap(badge, row, g);
      row.insertBefore(badge, elapsed);
    }
  } else {
    badge.style.marginRight = "0px";
    if (badge.parentElement !== row) {
      row.appendChild(badge);
    }
  }
  state.badge = badge;
  state.row = row;
  state.elapsed = elapsed;
}

function applyDoneMount(anchorId: string, state: DoneMount, g: WebGlobals): boolean {
  const doc = g.document;
  if (!doc) return false;

  const anchor = doc.getElementById(anchorId);
  if (!anchor) return false;

  const footer = findNextTurnFooter(anchor, doc.body);
  if (!footer) return false;

  const timingLabel = footer.querySelector('[data-testid="turn-footer-timing-label"]');
  const timingButton = timingLabel?.parentElement ?? null;
  const container = timingButton?.parentElement ?? footer;

  const existing = footer.querySelector(`[${DONE_ATTR}="${anchorId}"]`);
  let badge = existing ?? state.badge;
  if (!badge) {
    badge = doc.createElement("span");
    badge.setAttribute(DONE_ATTR, anchorId);
    styleBadge(badge);
  }

  const label = timingButton ? `${state.summary} ·` : state.summary;
  if (badge.textContent !== label) badge.textContent = label;
  if (badge.title !== state.details) badge.title = state.details;

  if (timingButton) {
    alignTrailingDotGap(badge, container, g);
    if (badge.parentElement !== container || badge.nextElementSibling !== timingButton) {
      container.insertBefore(badge, timingButton);
    }
  } else {
    badge.style.marginRight = "0px";
    if (badge.parentElement !== container) {
      container.appendChild(badge);
    }
  }
  state.badge = badge;
  return true;
}

export function syncInlineLiveStatus(anchorId: string, text: string | null, tooltip: string): void {
  const g = getWebGlobals();
  if (!g) return;
  let state = liveMounts.get(anchorId);
  if (!state) {
    if (!text) return;
    state = { text, tooltip, badge: null, row: null, elapsed: null, observer: null, observedRoot: null };
    liveMounts.set(anchorId, state);
  } else {
    state.text = text;
    state.tooltip = tooltip;
  }
  applyLiveMount(anchorId, state, g);
}

export function clearInlineLiveStatus(anchorId: string): void {
  const state = liveMounts.get(anchorId);
  if (!state) return;
  state.badge?.remove();
  state.observer?.disconnect();
  liveMounts.delete(anchorId);
}

export function syncInlineCompletedStatus(anchorId: string, summary: string, details: string): void {
  const g = getWebGlobals();
  if (!g || !g.document) return;

  let state = doneMounts.get(anchorId);
  if (!state) {
    state = { summary, details, badge: null, observer: null };
    doneMounts.set(anchorId, state);
  } else {
    state.summary = summary;
    state.details = details;
  }

  if (applyDoneMount(anchorId, state, g)) {
    state.observer?.disconnect();
    state.observer = null;
    return;
  }

  if (!state.observer && g.MutationObserver) {
    const anchor = g.document.getElementById(anchorId);
    const root = anchor ? findChatContainer(anchor, g.document.body) : g.document.body;
    if (!root) return;
    const obs = new g.MutationObserver(() => {
      const current = doneMounts.get(anchorId);
      if (!current) return;
      if (applyDoneMount(anchorId, current, g)) {
        current.observer?.disconnect();
        current.observer = null;
      }
    });
    obs.observe(root, { childList: true, subtree: true });
    state.observer = obs;
  }
}

export function clearInlineCompletedStatus(anchorId: string): void {
  const state = doneMounts.get(anchorId);
  if (!state) return;
  state.badge?.remove();
  state.observer?.disconnect();
  doneMounts.delete(anchorId);
}
