import { Platform } from "react-native";

export function readWebPathname(): string | null {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return null;
  }
  return window.location.pathname;
}
