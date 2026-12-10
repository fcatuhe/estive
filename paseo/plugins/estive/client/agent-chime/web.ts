import { Platform } from "react-native";

export interface WebFocusContext {
  focused: boolean;
  pathname: string;
}

export function readWebFocusContext(): WebFocusContext | null {
  if (Platform.OS !== "web" || typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  const visible = document.visibilityState === "visible";
  const hasFocus = typeof document.hasFocus === "function" ? document.hasFocus() : true;
  return {
    focused: visible && hasFocus,
    pathname: window.location.pathname,
  };
}
