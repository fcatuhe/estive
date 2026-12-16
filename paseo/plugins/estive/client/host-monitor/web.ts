import { Platform } from "react-native";

const FALLBACK_POLL_MS = 500;

interface NavigationLike {
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

export function readWebPathname(): string | null {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return null;
  }
  return window.location.pathname;
}

export function subscribeWebPathname(listener: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return () => {};
  }
  let lastPathname = window.location.pathname;
  const check = () => {
    const next = window.location.pathname;
    if (next !== lastPathname) {
      lastPathname = next;
      listener();
    }
  };

  window.addEventListener("popstate", check);
  window.addEventListener("hashchange", check);

  const nav = (window as unknown as { navigation?: NavigationLike }).navigation;
  const hasNavApi = typeof nav?.addEventListener === "function" && typeof nav?.removeEventListener === "function";
  if (hasNavApi) {
    nav.addEventListener?.("currententrychange", check);
  }
  const timer = hasNavApi ? null : setInterval(check, FALLBACK_POLL_MS);

  return () => {
    window.removeEventListener("popstate", check);
    window.removeEventListener("hashchange", check);
    if (hasNavApi) {
      nav.removeEventListener?.("currententrychange", check);
    }
    if (timer !== null) clearInterval(timer);
  };
}
