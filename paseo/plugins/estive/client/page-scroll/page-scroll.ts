export interface TreeNode {
  parentNode: TreeNode | null;
}

export interface FocusScope<T extends TreeNode> {
  isChat(node: TreeNode): node is T;
  isComposer(node: TreeNode): boolean;
  isEditable(node: TreeNode): boolean;
  isDialog(node: TreeNode): boolean;
  isPane(node: TreeNode): boolean;
  chatsIn(node: TreeNode): T[];
  composersIn(node: TreeNode): TreeNode[];
  openModals: TreeNode[];
}

function closest(node: TreeNode | null, test: (node: TreeNode) => boolean, stop: TreeNode | null = null): TreeNode | null {
  for (; node && node !== stop; node = node.parentNode) if (test(node)) return node;
  return null;
}

function isInside(node: TreeNode, ancestor: TreeNode): boolean {
  return closest(node, (other) => other === ancestor) !== null;
}

// The chat the page keys belong to: the focused chat itself, or the one beside the focused composer in its own pane.
export function chatForFocus<T extends TreeNode>(focus: TreeNode | null, scope: FocusScope<T>): T | undefined {
  if (!focus) return;
  const chat = ownChat(focus, scope);
  if (!chat || scope.openModals.some((modal) => !isInside(chat, modal))) return;
  return chat;
}

function ownChat<T extends TreeNode>(focus: TreeNode, scope: FocusScope<T>): T | undefined {
  const chat = closest(focus, scope.isChat) as T | null;
  if (chat) {
    // A text field or a dialog inside the chat keeps the keys.
    const owner = closest(focus, (node) => scope.isEditable(node) || scope.isDialog(node), chat);
    return owner ? undefined : chat;
  }

  const composer = closest(focus, scope.isComposer);
  if (!composer || closest(focus, scope.isDialog, composer)) return;
  for (let node = composer.parentNode; node; node = node.parentNode) {
    const chats = scope.chatsIn(node);
    if (chats.length > 0) {
      const [only] = chats;
      if (chats.length > 1 || scope.composersIn(node).length > 1) return;
      const samePane = closest(only, scope.isPane) === closest(composer, scope.isPane);
      const sameDialog = closest(only, scope.isDialog) === closest(composer, scope.isDialog);
      return samePane && sameDialog ? only : undefined;
    }
    if (scope.isPane(node) || scope.isDialog(node)) return;
  }
}

export interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export function covers(overlay: Box, chat: Box): boolean {
  const width = Math.min(overlay.right, chat.right) - Math.max(overlay.left, chat.left);
  const height = Math.min(overlay.bottom, chat.bottom) - Math.max(overlay.top, chat.top);
  return width > 1 && height > 1;
}

export const PAGE_OVERLAP_PX = 96;

export function pageStep(viewportHeight: number): number {
  return Math.max(viewportHeight * 0.8, viewportHeight - PAGE_OVERLAP_PX);
}

export function separatorOffset(viewportHeight: number, up: boolean): number {
  const overlap = viewportHeight - pageStep(viewportHeight);
  return up ? overlap / 2 : viewportHeight - overlap / 2;
}

export interface ScrollBounds {
  viewportHeight: number;
  scrollTop: number;
  scrollHeight: number;
}

export interface SingletonSlot {
  refs: number;
  cleanup: () => void;
}

export function acquireSharedSingleton(store: Record<PropertyKey, unknown>, key: symbol, start: () => () => void): () => void {
  let slot = store[key] as SingletonSlot | undefined;
  if (!slot) {
    slot = { refs: 0, cleanup: start() };
    store[key] = slot;
  }
  slot.refs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = store[key] as SingletonSlot | undefined;
    if (!current) return;
    current.refs -= 1;
    if (current.refs <= 0) {
      delete store[key];
      current.cleanup();
    }
  };
}

export function isAtBottom({ viewportHeight, scrollTop, scrollHeight }: ScrollBounds): boolean {
  return scrollTop + viewportHeight >= scrollHeight - 2;
}

export interface PageTurn extends ScrollBounds {
  scrolled: number;
  up: boolean;
}

export function separatorOffsets({ viewportHeight, scrollTop, scrollHeight, scrolled, up }: PageTurn): number[] {
  const offsets: number[] = [];
  if (scrolled !== 0) offsets.push(separatorOffset(viewportHeight, up) - scrolled);
  if (scrollTop > 0) offsets.push(separatorOffset(viewportHeight, true));
  if (!isAtBottom({ viewportHeight, scrollTop, scrollHeight })) offsets.push(separatorOffset(viewportHeight, false));
  return offsets.filter((offset, index) => offsets.findIndex((other) => Math.abs(other - offset) < 2) === index);
}
