import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { useClient } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useResolvedTheme } from "@/stores/theme";
import { loginPaste } from "./login-paste";
import { PasteQuestion } from "./paste-question";
import { pastedText, runsAtOnce, withoutEnter } from "./terminal-paste";

const themes = {
  dark: {
    background: "#14161b",
    foreground: "#d9dce3",
    cursor: "#40c0f0",
    selectionBackground: "#40c0f040",
    black: "#1c1f26",
    green: "#7fd19b",
    cyan: "#7cc7e8",
    yellow: "#f2c66d",
    red: "#f28b82",
    blue: "#8ab4f8",
    magenta: "#c79bf2",
    white: "#d9dce3",
  },
  light: {
    background: "#fbfbfc",
    foreground: "#2a2e37",
    cursor: "#0a6a96",
    selectionBackground: "#0a6a9630",
    black: "#2a2e37",
    green: "#1f8a4c",
    cyan: "#1b7a9e",
    yellow: "#9a6a00",
    red: "#c2382f",
    blue: "#2b5fd9",
    magenta: "#8a3fc7",
    white: "#6b7280",
  },
};

/**
 * Programs pick colours for a dark terminal (bright yellow, bright white): on light, xterm darkens
 * what would be unreadable.
 */
const minimumContrast = { dark: 1, light: 4.5 };

/** Terminals opened per slot (`<session>:<slot>`), re-attached when the view remounts. */
const attached = new Map<string, string>();

/**
 * xterm.js wired to a `TerminalChannel` from the client (§12.1). Session terminals live in the
 * runner, so unmounting only detaches and the next mount re-attaches with its scrollback.
 * `ephemeral` terminals (setup sign-in) are killed on unmount instead.
 */
export function TerminalView({
  sessionId,
  command,
  className,
  slot = "panel",
  ephemeral = false,
  login = false,
  onExit,
}: {
  sessionId: string | null;
  command?: string;
  className?: string;
  /** Distinguishes several terminals of one session (panel, drawer). */
  slot?: string;
  ephemeral?: boolean;
  login?: boolean;
  onExit?: (exitCode: number | null) => void;
}) {
  const client = useClient();
  const theme = useResolvedTheme();
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  /** Pasted lines the shell would run at once, until the user says so. */
  const [asked, setAsked] = useState<string | null>(null);
  const notifyExit = useEffectEvent((exitCode: number | null) => onExit?.(exitCode));

  // biome-ignore lint/correctness/useExhaustiveDependencies: theme is applied separately below.
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const term = new Terminal({
      fontFamily: '"Geist Mono Variable", ui-monospace, monospace',
      fontSize: 12,
      lineHeight: 1.35,
      cursorBlink: true,
      scrollback: 5000,
      theme: themes[theme],
      minimumContrastRatio: minimumContrast[theme],
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    termRef.current = term;
    const key = `${sessionId ?? "home"}:${slot}`;
    const ptyId = ephemeral ? undefined : attached.get(key);
    const channel = client.openTerminal({
      sessionId,
      command,
      ptyId,
      ephemeral: ephemeral && login,
    });
    const offData = channel.onData((d) => term.write(d));
    const offEvent = channel.onEvent((e) => {
      if (e.type === "opened" && !ephemeral) attached.set(key, e.ptyId);
      if (e.type === "exited") {
        if (!ephemeral) attached.delete(key);
        term.options.disableStdin = true;
        term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
        notifyExit(e.exitCode);
      }
      if (e.type === "error") {
        if (ptyId) attached.delete(key);
        term.write(`\r\n\x1b[31m${e.message}\x1b[0m\r\n`);
      }
    });
    const offInput = term.onData((d) => channel.write(d));
    const offPaste = login ? bindLoginPaste(term, element) : bindPaste(term, element, setAsked);
    if (login) term.focus();
    const resize = () => {
      try {
        fit.fit();
        channel.resize(term.cols, term.rows);
      } catch {
        // Hidden or zero-size container; ignore until visible.
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => {
      observer.disconnect();
      offData();
      offEvent();
      offInput.dispose();
      offPaste?.();
      if (ephemeral && !login) channel.kill();
      else channel.close();
      term.dispose();
      termRef.current = null;
    };
  }, [client, sessionId, command, slot, ephemeral, login]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = themes[theme];
  }, [theme]);

  return (
    <div className={cn("h-full p-2", className)} style={{ background: themes[theme].background }}>
      <div ref={host} className="h-full w-full" data-testid="terminal" />
      <PasteQuestion
        text={asked}
        onAnswer={(yes) => {
          if (yes && asked !== null) termRef.current?.paste(asked);
          setAsked(null);
          termRef.current?.focus();
        }}
      />
    </div>
  );
}

/** Paste text without what a page can hide in it, and ask first where its lines would run. */
function bindPaste(term: Terminal, element: HTMLElement, ask: (text: string) => void): () => void {
  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (term.options.disableStdin) return;
    const text = pastedText(event.clipboardData?.getData("text/plain") ?? "");
    if (!text) return;
    const { bracketedPasteMode } = term.modes;
    if (runsAtOnce(text, bracketedPasteMode)) ask(text);
    else term.paste(bracketedPasteMode ? text : withoutEnter(text));
  };
  element.addEventListener("paste", onPaste, true);
  return () => element.removeEventListener("paste", onPaste, true);
}

function bindLoginPaste(term: Terminal, element: HTMLElement): () => void {
  const paste = (text: string) => {
    if (term.options.disableStdin) return;
    const code = loginPaste(text);
    if (code) term.paste(code);
  };
  // Leave Ctrl+V to the browser's native paste action instead of emitting Ctrl+V as terminal input.
  term.attachCustomKeyEventHandler(
    (event) =>
      !((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "v"),
  );
  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    paste(event.clipboardData?.getData("text/plain") ?? "");
  };
  let disposed = false;
  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (term.options.disableStdin) return;
    term.focus();
    if (!navigator.clipboard) {
      toast.error("Clipboard unavailable. Paste with Ctrl+V or ⌘V.");
      return;
    }
    void navigator.clipboard.readText().then(
      (text) => {
        if (!disposed) paste(text);
      },
      () => {
        if (!disposed) toast.error("Clipboard unavailable. Paste with Ctrl+V or ⌘V.");
      },
    );
  };
  element.addEventListener("paste", onPaste, true);
  element.addEventListener("contextmenu", onContextMenu, true);
  return () => {
    disposed = true;
    element.removeEventListener("paste", onPaste, true);
    element.removeEventListener("contextmenu", onContextMenu, true);
  };
}
