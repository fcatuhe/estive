import { Platform } from "react-native";
import {
  acquireSharedSingleton,
  chatForFocus,
  covers,
  type FocusScope,
  isAtBottom,
  pageStep,
  separatorOffsets,
  type TreeNode,
} from "./page-scroll.ts";

const CHAT_SCROLLER = '[data-testid="agent-chat-scroll"]';
const COMPOSER = '[data-testid="message-input-root"]';
const PANE = '[data-testid^="workspace-pane-"]';
const DIALOG = '[role="dialog"], [aria-modal="true"]';
const MODAL = '[aria-modal="true"]';
const EDITABLE = "input, textarea, select";
const KEEP_OVERLAYS = [
  '[data-testid="chat-outline-rail"]',
  '[data-testid="workspace-overlay-scrollbar"]',
  '[role="alert"]',
  '[role="alertdialog"]',
  '[role="status"]',
  "[aria-live]",
  DIALOG,
  '[data-testid="agent-timeline-sync-error"]',
  '[data-testid="agent-history-overlay"]',
  '[data-testid="agent-initial-fill"]',
  '[data-testid="agent-archiving-overlay"]',
  '[data-testid="agent-load-error"]',
  '[data-testid$="-toast"]',
].join(", ");
const OWN_PAGING_KEYS = ".xterm, .cm-editor";
const KEYBOARD_MODE = "data-page-scroll-keyboard";
const SEPARATOR = "data-page-scroll-separator";
const HIDDEN_OVERLAY = "data-page-scroll-hidden";
const HIDE_OVERLAYS = `
  html[${KEYBOARD_MODE}] [data-testid="scroll-to-bottom-button"] { display: none; }
  [${HIDDEN_OVERLAY}] { visibility: hidden !important; }
`;
const SEPARATOR_INSET = 16;

interface Separator {
  anchor: Element;
  offset: number;
  line: HTMLElement;
}

interface SeparatorState {
  chat: HTMLElement;
  lines: Separator[];
  frame: number;
  cleanup: () => void;
}

let separators: SeparatorState | null = null;
let keyboardMode = false;
let overlayScrollCleanup: (() => void) | null = null;

const PAGE_SCROLL_SLOT = Symbol.for("estive.pageScroll");

export function listenForPageKeys(): () => void {
  if (Platform.OS !== "web") return () => {};
  return acquireSharedSingleton(globalThis as unknown as Record<PropertyKey, unknown>, PAGE_SCROLL_SLOT, mountPageKeys);
}

function mountPageKeys(): () => void {
  const style = document.createElement("style");
  style.textContent = HIDE_OVERLAYS;
  document.head.append(style);
  window.addEventListener("keydown", enterKeyboardMode, true);
  window.addEventListener("pointermove", enterMouseMode, { capture: true, passive: true });
  window.addEventListener("wheel", enterMouseMode, { capture: true, passive: true });

  return () => {
    window.removeEventListener("keydown", enterKeyboardMode, true);
    window.removeEventListener("pointermove", enterMouseMode, true);
    window.removeEventListener("wheel", enterMouseMode, true);
    document.documentElement.removeAttribute(KEYBOARD_MODE);
    keyboardMode = false;
    showOverlays();
    style.remove();
    removeSeparators();
  };
}

function enterKeyboardMode(event: KeyboardEvent) {
  if (!event.isTrusted) return;
  if (!keyboardMode) {
    document.documentElement.setAttribute(KEYBOARD_MODE, "");
    keyboardMode = true;
  }
  if (!scrollChatByPage(event)) removeSeparators();
}

function enterMouseMode(event: PointerEvent | WheelEvent) {
  if (event.type === "pointermove" && event.movementX === 0 && event.movementY === 0) return;
  if (keyboardMode) {
    document.documentElement.removeAttribute(KEYBOARD_MODE);
    keyboardMode = false;
  }
  if (overlayScrollCleanup) showOverlays();
  if (event.type === "wheel" && separators) removeSeparators();
}

function scrollChatByPage(event: KeyboardEvent): boolean {
  if (event.key !== "PageUp" && event.key !== "PageDown") return false;
  if (event.isComposing || event.defaultPrevented) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (event.target instanceof Element && event.target.closest(OWN_PAGING_KEYS)) return false;

  const chat = chatForFocus(document.activeElement, focusScope());
  if (!chat) return false;

  event.preventDefault();
  const up = event.key === "PageUp";
  // INFO: fc 25oct26 Paseo snaps the chat back to the bottom unless its own PageUp listener sees the key first
  if (up) chat.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
  const scrollTopBefore = chat.scrollTop;
  chat.scrollBy({ top: (up ? -1 : 1) * pageStep(chat.clientHeight), behavior: "instant" });
  syncOverlays(chat);

  removeSeparators();
  const { clientHeight: viewportHeight, scrollTop, scrollHeight } = chat;
  const offsets = separatorOffsets({ viewportHeight, scrollTop, scrollHeight, scrolled: scrollTop - scrollTopBefore, up });
  showSeparators(chat, offsets);
  return true;
}

function isVisible(element: Element): boolean {
  return element.getClientRects().length > 0;
}

function visibleIn(node: TreeNode, selector: string): HTMLElement[] {
  if (!(node instanceof Element || node instanceof Document)) return [];
  return [...node.querySelectorAll<HTMLElement>(selector)].filter(isVisible);
}

function matcher(selector: string) {
  return (node: TreeNode) => node instanceof Element && node.matches(selector);
}

function focusScope(): FocusScope<HTMLElement> {
  return {
    isChat: (node): node is HTMLElement => node instanceof HTMLElement && node.matches(CHAT_SCROLLER),
    isComposer: matcher(COMPOSER),
    isEditable: (node) => node instanceof HTMLElement && (node.matches(EDITABLE) || node.isContentEditable),
    isDialog: matcher(DIALOG),
    isPane: matcher(PANE),
    chatsIn: (node) => visibleIn(node, CHAT_SCROLLER),
    composersIn: (node) => visibleIn(node, COMPOSER),
    openModals: visibleIn(document, MODAL),
  };
}

function chatIsAtBottom(chat: HTMLElement): boolean {
  return isAtBottom({ viewportHeight: chat.clientHeight, scrollTop: chat.scrollTop, scrollHeight: chat.scrollHeight });
}

function syncOverlays(chat: HTMLElement) {
  if (chatIsAtBottom(chat)) {
    showOverlays();
  } else {
    hideOverlays(chat);
  }
}

// INFO: fc 15nov26 Paseo draws its overlays after the chat in the DOM, so only later siblings that cover it are hidden, never backgrounds drawn before it
function hideOverlays(chat: HTMLElement) {
  const chatBox = chat.getBoundingClientRect();
  for (let node: Element = chat; node.parentElement && node.parentElement !== document.body; node = node.parentElement) {
    for (let sibling = node.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
      if (sibling.hasAttribute(SEPARATOR) || sibling.contains(document.activeElement)) continue;
      if (sibling.matches(KEEP_OVERLAYS) || sibling.querySelector(KEEP_OVERLAYS)) continue;
      if (covers(sibling.getBoundingClientRect(), chatBox)) sibling.setAttribute(HIDDEN_OVERLAY, "");
    }
  }
  if (!overlayScrollCleanup) {
    const onScroll = () => {
      if (chatIsAtBottom(chat)) showOverlays();
    };
    chat.addEventListener("scroll", onScroll, { passive: true });
    overlayScrollCleanup = () => chat.removeEventListener("scroll", onScroll);
  }
}

function showOverlays() {
  overlayScrollCleanup?.();
  overlayScrollCleanup = null;
  for (const overlay of document.querySelectorAll(`[${HIDDEN_OVERLAY}]`)) overlay.removeAttribute(HIDDEN_OVERLAY);
}

function showSeparators(chat: HTMLElement, offsets: number[]) {
  const viewport = chat.parentElement;
  if (!viewport) return;
  const chatRect = chat.getBoundingClientRect();
  const lines = offsets.flatMap((offset) => {
    const separator = drawSeparator(chat, chatRect, chatRect.top + offset);
    if (separator) viewport.append(separator.line);
    return separator ? [separator] : [];
  });
  if (lines.length === 0) return;
  const schedule = () => {
    if (!separators || separators.frame) return;
    separators.frame = requestAnimationFrame(() => updateAnchors(true));
  };
  const resizes = new ResizeObserver(schedule);
  resizes.observe(chat);
  const mutations = new MutationObserver(schedule);
  mutations.observe(viewport, { childList: true });
  chat.addEventListener("scroll", schedule, { passive: true });
  separators = {
    chat,
    lines,
    frame: 0,
    cleanup: () => {
      chat.removeEventListener("scroll", schedule);
      resizes.disconnect();
      mutations.disconnect();
    },
  };
  updateAnchors(false);
}

function drawSeparator(chat: HTMLElement, chatRect: DOMRect, edgeY: number): Separator | undefined {
  const anchor = chat.firstElementChild;
  if (!anchor) return;
  const y = betweenTextLines(chatRect, edgeY);

  const line = document.createElement("div");
  line.setAttribute("aria-hidden", "true");
  line.setAttribute(SEPARATOR, "");
  Object.assign(line.style, {
    position: "absolute",
    left: `${SEPARATOR_INSET}px`,
    right: `${SEPARATOR_INSET}px`,
    borderTop: "1px dashed var(--colors-foreground-muted, currentColor)",
    opacity: "0.7",
    zIndex: "1",
    pointerEvents: "none",
  });
  return { anchor, offset: y - anchor.getBoundingClientRect().top, line };
}

function betweenTextLines(chatRect: DOMRect, y: number): number {
  for (const ratio of [0.35, 0.5, 0.25]) {
    const x = chatRect.left + chatRect.width * ratio;
    const textLine = document.caretPositionFromPoint(x, y)?.getClientRect();
    if (!textLine || y < textLine.top || y > textLine.bottom) continue;
    return y - textLine.top < textLine.bottom - y ? textLine.top - 1 : textLine.bottom + 1;
  }
  return y;
}

function updateAnchors(resyncOverlays: boolean) {
  if (!separators) return;
  separators.frame = 0;
  const { chat, lines } = separators;
  if (!chat.isConnected) return removeSeparators();
  if (resyncOverlays && overlayScrollCleanup && keyboardMode) {
    syncOverlays(chat);
  }

  const chatTop = chat.getBoundingClientRect().top;
  for (const { anchor, offset, line } of lines) {
    const top = anchor.getBoundingClientRect().top + offset - chatTop;
    line.style.display = !anchor.isConnected || top < 0 || top > chat.clientHeight ? "none" : "";
    line.style.top = `${top}px`;
  }
}

function removeSeparators() {
  if (!separators) return;
  cancelAnimationFrame(separators.frame);
  separators.cleanup();
  for (const { line } of separators.lines) line.remove();
  separators = null;
}
