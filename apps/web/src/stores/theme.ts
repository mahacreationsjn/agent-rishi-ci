import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";

export type ThemePreference = "dark" | "light" | "system";

interface ThemeState {
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
  toggle: () => void;
}

/** Resolve `system` against the OS setting. */
export function resolveTheme(preference: ThemePreference): "dark" | "light" {
  if (preference !== "system") return preference;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** The browser's own bar around the page, as `public/theme.js` colours it. */
const BAR = { dark: "#0d0e12", light: "#f9fafb" };

/** Apply the theme class to `<html>`, and its colour to the browser's bar. */
function applyTheme(preference: ThemePreference): void {
  const theme = resolveTheme(preference);
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", BAR[theme]);
}

function onSystemThemeChange(listener: () => void): () => void {
  const system = window.matchMedia("(prefers-color-scheme: light)");
  system.addEventListener("change", listener);
  return () => system.removeEventListener("change", listener);
}

/** Keep the page in the chosen theme, following the system's while it is set to System. */
export function startTheme(): () => void {
  const apply = () => applyTheme(useThemeStore.getState().preference);
  apply();
  const stops = [useThemeStore.subscribe(apply), onSystemThemeChange(apply)];
  return () => {
    for (const stop of stops) stop();
  };
}

/** The theme actually applied right now (`system` resolved). */
export function useResolvedTheme(): "dark" | "light" {
  const preference = useThemeStore((s) => s.preference);
  return useSyncExternalStore(onSystemThemeChange, () => resolveTheme(preference));
}

/** Theme preference, persisted per browser (dark-first). */
export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => ({
      preference: "dark",
      setPreference: (preference) => set({ preference }),
      toggle: () =>
        set({ preference: resolveTheme(get().preference) === "dark" ? "light" : "dark" }),
    }),
    { name: "agent-rishi.theme" },
  ),
);
