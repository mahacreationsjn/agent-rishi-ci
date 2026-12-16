import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startTheme, useResolvedTheme, useThemeStore } from "@/stores/theme";

const WEB = join(import.meta.dirname, "..");
const root = document.documentElement;
const bar = () => document.querySelector('meta[name="theme-color"]')?.getAttribute("content");

/** The system's setting, which a test can change while the page is open. */
function systemTheme(initial: "light" | "dark") {
  let light = initial === "light";
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    get matches() {
      return media.includes("light") ? light : !light;
    },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  }));
  return (next: "light" | "dark") => {
    light = next === "light";
    for (const fn of listeners) fn();
  };
}

function Theme() {
  return <output>{useResolvedTheme()}</output>;
}

let stop: (() => void) | undefined;
beforeEach(() => {
  document.head.innerHTML = '<meta name="theme-color" content="#0d0e12" />';
  root.className = "dark";
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  localStorage.clear();
  useThemeStore.setState({ preference: "dark" });
});

describe("theme", () => {
  it("follows the system while the page is open when set to System", () => {
    const setSystem = systemTheme("dark");
    useThemeStore.setState({ preference: "system" });
    stop = startTheme();
    render(<Theme />);
    expect(root.classList.contains("dark")).toBe(true);

    act(() => setSystem("light"));
    expect(root.classList.contains("dark")).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("light");
  });

  it("stays as chosen when the system changes", () => {
    const setSystem = systemTheme("dark");
    useThemeStore.setState({ preference: "dark" });
    stop = startTheme();
    render(<Theme />);
    act(() => setSystem("light"));
    expect(root.classList.contains("dark")).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("dark");
  });

  it("colours the browser's bar like the page", () => {
    systemTheme("dark");
    stop = startTheme();
    expect(bar()).toBe("#0d0e12");
    act(() => useThemeStore.setState({ preference: "light" }));
    expect(bar()).toBe("#f9fafb");
  });
});

describe("the first paint", () => {
  const script = () => readFileSync(join(WEB, "public/theme.js"), "utf8");
  const start = () => new Function(script())();

  it("loads the saved theme before the page is drawn", () => {
    const html = readFileSync(join(WEB, "index.html"), "utf8");
    // A file of our own: the Content-Security-Policy allows no inline script.
    expect(html).toContain('<script src="/theme.js"></script>');
    expect(html.indexOf("/theme.js")).toBeLessThan(html.indexOf("<body>"));
  });

  it.each([
    ["light", "dark", false],
    ["dark", "light", true],
    ["system", "light", false],
    ["system", "dark", true],
  ] as const)("saved %s on a %s system", (preference, system, dark) => {
    systemTheme(system);
    useThemeStore.setState({ preference });
    start();
    expect(root.classList.contains("dark")).toBe(dark);
    expect(bar()).toBe(dark ? "#0d0e12" : "#f9fafb");
  });

  it("stays dark when nothing, or something unreadable, is saved", () => {
    systemTheme("light");
    localStorage.clear();
    start();
    expect(root.classList.contains("dark")).toBe(true);
    localStorage.setItem("agent-rishi.theme", "{");
    start();
    expect(root.classList.contains("dark")).toBe(true);
  });
});
