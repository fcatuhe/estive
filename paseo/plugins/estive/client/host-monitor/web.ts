import { Platform } from "react-native";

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
  const nav = (window as unknown as { navigation?: NavigationLike }).navigation;
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  nav?.addEventListener?.("currententrychange", listener);

  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
    nav?.removeEventListener?.("currententrychange", listener);
  };
}
