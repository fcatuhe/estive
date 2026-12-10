import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acquireSharedSingleton,
  chatForFocus,
  covers,
  type FocusScope,
  isAtBottom,
  pageStep,
  separatorOffset,
  separatorOffsets,
  type TreeNode,
} from "../client/page-scroll/page-scroll.ts";

type Kind = "chat" | "composer" | "editable" | "dialog" | "pane" | "hidden";

interface FakeNode extends TreeNode {
  parentNode: FakeNode | null;
  name: string;
  kinds: Kind[];
}

const all: FakeNode[] = [];

function node(parentNode: FakeNode | null, name = "", ...kinds: Kind[]): FakeNode {
  const created = { parentNode, name, kinds };
  all.push(created);
  return created;
}

function inside(child: FakeNode, ancestor: TreeNode): boolean {
  for (let other = child.parentNode; other; other = other.parentNode) if (other === ancestor) return true;
  return false;
}

function within(ancestor: TreeNode, kind: Kind): FakeNode[] {
  return all.filter((other) => other.kinds.includes(kind) && !other.kinds.includes("hidden") && inside(other, ancestor));
}

const is = (kind: Kind) => (other: TreeNode) => (other as FakeNode).kinds.includes(kind);

function scope(openModals: FakeNode[] = []): FocusScope<FakeNode> {
  return {
    isChat: (other): other is FakeNode => is("chat")(other),
    isComposer: is("composer"),
    isEditable: is("editable"),
    isDialog: is("dialog"),
    isPane: is("pane"),
    chatsIn: (ancestor) => within(ancestor, "chat"),
    composersIn: (ancestor) => within(ancestor, "composer"),
    openModals,
  };
}

const focusChat = (focus: FakeNode | null, openModals: FakeNode[] = []) => chatForFocus(focus, scope(openModals))?.name;

// Shaped like Paseo's DOM: workspace-pane-<id> > ... > dock > [content > agent-chat-scroll, message-input-root].
const body = node(null);
const workspace = node(body);
const leftPane = node(workspace, "", "pane");
const leftTabs = node(leftPane);
const leftTab = node(leftTabs, "tab");
const leftDock = node(leftPane);
const leftContent = node(leftDock);
const leftChat = node(leftContent, "left chat", "chat");
const leftChatButton = node(leftChat);
const leftChatField = node(leftChat, "", "editable");
const leftComposer = node(leftDock, "", "composer");
const leftMessageBox = node(leftComposer, "", "editable");
const rightPane = node(workspace, "", "pane");
const rightDock = node(rightPane);
const rightContent = node(rightDock);
const rightChat = node(rightContent, "right chat", "chat");
const rightComposer = node(rightDock, "", "composer");
const rightMessageBox = node(rightComposer, "", "editable");
const diffPane = node(workspace, "", "pane");
const commitMessage = node(diffPane, "", "editable");
const importSheet = node(body, "", "dialog");
const importList = node(importSheet);
const agentSheet = node(body, "", "dialog");
const sheetChat = node(agentSheet, "sheet chat", "chat");
const setupDialog = node(body, "", "dialog");
const setupComposer = node(setupDialog, "", "composer");
const setupMessageBox = node(setupComposer, "", "editable");
const newWorkspaceScreen = node(body);
const newWorkspaceComposer = node(newWorkspaceScreen, "", "composer");
const leftHiddenTab = node(leftPane);
node(leftHiddenTab, "hidden chat", "chat", "hidden");

test("pages the chat beside the message box that holds the focus", () => {
  assert.equal(focusChat(leftMessageBox), "left chat");
  assert.equal(focusChat(rightMessageBox), "right chat");
});

test("pages the chat that holds the focus itself", () => {
  assert.equal(focusChat(leftChat), "left chat");
  assert.equal(focusChat(leftChatButton), "left chat");
  assert.equal(focusChat(sheetChat), "sheet chat");
});

test("leaves the keys to text fields inside the chat", () => {
  assert.equal(focusChat(leftChatField), undefined);
});

test("pages nothing when nothing has focus", () => {
  assert.equal(focusChat(null), undefined);
  assert.equal(focusChat(body), undefined);
});

test("leaves the keys alone when the focus is outside a chat and its message box", () => {
  assert.equal(focusChat(leftTab), undefined);
  assert.equal(focusChat(leftPane), undefined);
  assert.equal(focusChat(commitMessage), undefined);
});

test("leaves the keys to dialogs over the chat", () => {
  assert.equal(focusChat(importList), undefined);
  assert.equal(focusChat(setupMessageBox), undefined);
});

test("pages no chat while a modal it is not in is open", () => {
  assert.equal(focusChat(leftMessageBox, [importSheet]), undefined);
  assert.equal(focusChat(sheetChat, [agentSheet]), "sheet chat");
});

test("pages no chat from a message box outside any agent pane", () => {
  assert.equal(focusChat(newWorkspaceComposer), undefined);
});

// Keep 96px of overlap (48px = two 24px lines on each side of the separator), falling back to 80% on short panes.
test("pages with two shared lines of overlap", () => {
  assert.equal(pageStep(200), 160);
  assert.equal(pageStep(800), 704);
});

// The 96px both pages share has the separator in its middle, 48px from the edge that was left behind.
test("draws the separator in the middle of the lines both pages show", () => {
  assert.equal(separatorOffset(800, false), 752);
  assert.equal(separatorOffset(800, true), 48);
});

// After a full page down, the edge just left behind is also where Page Up would bring it back.
test("marks where both page keys would go in the middle of the chat", () => {
  assert.deepEqual(separatorOffsets({ viewportHeight: 800, scrollTop: 1520, scrollHeight: 5000, scrolled: 704, up: false }), [48, 752]);
});

test("keeps the edge left behind when the page stops short at the end", () => {
  assert.deepEqual(separatorOffsets({ viewportHeight: 800, scrollTop: 4200, scrollHeight: 5000, scrolled: 300, up: false }), [452, 48]);
});

test("marks no page above the start of the chat", () => {
  assert.deepEqual(separatorOffsets({ viewportHeight: 800, scrollTop: 0, scrollHeight: 5000, scrolled: -100, up: true }), [148, 752]);
});

const chatBox = { top: 100, right: 800, bottom: 900, left: 0 };

test("hides an overlay that sits over the chat", () => {
  assert.equal(covers({ top: 850, right: 400, bottom: 880, left: 16 }, chatBox), true);
});

test("keeps what only touches the edge of the chat", () => {
  assert.equal(covers({ top: 900, right: 800, bottom: 1000, left: 0 }, chatBox), false);
  assert.equal(covers({ top: 0, right: 800, bottom: 100.5, left: 0 }, chatBox), false);
});

test("detects when the chat is on its last page", () => {
  assert.equal(isAtBottom({ viewportHeight: 800, scrollTop: 4200, scrollHeight: 5000 }), true);
  assert.equal(isAtBottom({ viewportHeight: 800, scrollTop: 4198.5, scrollHeight: 5000 }), true);
  assert.equal(isAtBottom({ viewportHeight: 800, scrollTop: 0, scrollHeight: 600 }), true);
  assert.equal(isAtBottom({ viewportHeight: 800, scrollTop: 4100, scrollHeight: 5000 }), false);
  assert.deepEqual(separatorOffsets({ viewportHeight: 800, scrollTop: 0, scrollHeight: 600, scrolled: 0, up: true }), []);
  assert.deepEqual(separatorOffsets({ viewportHeight: 800, scrollTop: 4198.5, scrollHeight: 5000, scrolled: 300, up: false }), [452, 48]);
});

test("pages no chat from a message box outside its pane", () => {
  const screen = node(null);
  const pane = node(screen, "", "pane");
  node(pane, "lone chat", "chat");
  const homeComposer = node(screen, "", "composer");
  assert.equal(focusChat(homeComposer), undefined);
});

test("shares one window listener across multiple hosts until the last releases", () => {
  const store: Record<PropertyKey, unknown> = {};
  const key = Symbol("page-scroll");
  const events: string[] = [];
  const start = () => {
    events.push("mount");
    return () => events.push("unmount");
  };

  const releaseA = acquireSharedSingleton(store, key, start);
  const releaseB = acquireSharedSingleton(store, key, start);
  assert.deepEqual(events, ["mount"]);

  releaseA();
  releaseA();
  assert.deepEqual(events, ["mount"]);

  releaseB();
  assert.deepEqual(events, ["mount", "unmount"]);

  const releaseC = acquireSharedSingleton(store, key, start);
  releaseC();
  assert.deepEqual(events, ["mount", "unmount", "mount", "unmount"]);
});
