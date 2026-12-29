# The Agent Rishi desktop app

The desktop app is Agent Rishi as an app on your computer: its own window, a tray (menu bar) icon that shows what your agents are doing, notifications, a badge for things waiting on you, and automatic updates. It runs the same server, runner and UI as `agent-rishi`, on the same data, so you can use either and switch whenever you like.

You don't need Node.js or npm for the desktop app. You still need the tools your agents use (git, and Claude Code and/or Codex), exactly as with `agent-rishi`.

## Install

Download the installer for your edition and system:

- **Agent Rishi Solo:** [Solo releases](https://github.com/sventkrtl/agent-rishi-solo-releases/releases/latest), for Windows and Linux.
- **Agent Rishi Enterprise:** [Enterprise releases](https://github.com/sventkrtl/agent-rishi-enterprise-releases/releases/latest), for Linux.
- **Agent Rishi**, the base both are built on: this repository's [releases](https://github.com/sventkrtl/agent-rishi/releases/latest), for Windows and Linux.

[Editions](../editions/README.md) says what each is for. Installers for macOS aren't published: build one on a Mac with `pnpm desktop:dist`. The table names the files of the base edition; the others carry their edition's name, such as `agent-rishi-solo-setup-<version>.exe`.

| System | File | Notes |
|---|---|---|
| Windows 10/11 (x64) | `Agent-Rishi-Setup-<version>.exe` | Installs for your user only (no admin prompt) into `%LOCALAPPDATA%\Programs\Agent Rishi`, with Start menu and desktop shortcuts and an uninstaller (Settings > Apps) |
| macOS (Apple silicon) | `Agent Rishi-<version>-arm64.dmg` | Drag Agent Rishi to Applications |
| macOS (Intel) | `Agent Rishi-<version>-x64.dmg` | |
| Linux (x64) | `Agent-Rishi-<version>-x86_64.AppImage` | `chmod +x` it and run it; it can update itself |
| Debian/Ubuntu (x64) | `agent_rishi_<version>_amd64.deb` | `sudo apt install ./agent_rishi_<version>_amd64.deb` |

### Unsigned builds

Releases carry a publisher signature only when the project's signing certificates are configured. Without one the app works, but your system warns you the first time you open it. An unsigned Windows build also can't check who published an update: it trusts the release repository it downloads from.

#### Windows

SmartScreen says "Windows protected your PC". Choose **More info**, then **Run anyway**.

#### macOS

Without a Developer ID, the macOS app is signed ad hoc and isn't notarized by Apple, so macOS can't verify who made it. You allow it once:

1. Open the `.dmg` and drag **Agent Rishi** to **Applications**.
2. Open Agent Rishi from Applications. macOS says it can't verify that Agent Rishi is free of malware (or that it's from an unidentified developer). Choose **Done** (or **OK**); don't move it to the Bin.
3. Open **System Settings › Privacy & Security** and scroll down to **Security**. Next to the message about Agent Rishi, choose **Open Anyway**.
4. Open Agent Rishi again and choose **Open Anyway** in the dialog. Enter your password if asked.

After that Agent Rishi opens normally. On macOS 14 and earlier you can instead Control-click (or right-click) Agent Rishi in Applications, choose **Open**, then **Open** again.

**If macOS says "Agent Rishi is damaged and can't be opened"** (version 0.4.4 and earlier weren't signed at all, which macOS reports this way), don't move it to the Bin. Remove the download flag macOS put on the app instead:

1. Open **Terminal** (in Applications › Utilities).
2. Run this command:

   ```sh
   xattr -dr com.apple.quarantine /Applications/Agent Rishi.app
   ```

3. Open Agent Rishi again.

**A macOS app without a Developer ID can't update itself:** macOS only installs updates into an app signed with a Developer ID, so download new versions from the [latest GitHub Release](https://github.com/sventkrtl/agent-rishi/releases/latest) and drag them over the old one. **Settings › About** says when this applies.

## First launch

The app uses the same data folder as `agent-rishi`: `~/.agent-rishi` (or `AGENT_RISHI_HOME`). On launch it:

1. **Attaches** to an Agent Rishi server that is already running for that folder (for example one you started with `agent-rishi`), or
2. **starts its own** server on port 4317 (or any free port if 4317 is taken), which starts the runner as usual.

Then the window opens on the UI, already signed in. A first launch shows the same setup checklist as the browser; it reports Node.js as "built into the app".

The app's server and runner keep running between windows, so they may have started before you installed or fixed a CLI. You don't need to restart anything. **Re-check** on the setup checklist looks again: on Windows it first adds new folders from your user and system `Path`, and it always looks in the installers' own folders, such as `%USERPROFILE%\.local\bin` for the native Claude Code installer. A copy that is found but doesn't run shows as **installed but broken**, with its path. See [Troubleshooting](troubleshooting.md#claude-code-codex-or-opencode-is-installed-but-broken).

## The window and the tray

- **Closing the window** keeps Agent Rishi running in the tray (Windows, Linux) or menu bar (macOS), so agents, automations and notifications carry on. Click the tray icon (or choose **Open Agent Rishi**) to bring it back. Turn this off under **Settings > App > Keep running in the tray**.
- **The tray** shows how many agents are running and how many are waiting on you, plus the inbox count, and has **Open the inbox**, the next update step when there is one, **Quit Agent Rishi** and **Quit and Stop Agents**.
- **Quit** really quits: it closes the window and the server. Like stopping `agent-rishi` with Ctrl+C, the **runner keeps running**, so agents in the middle of a turn finish it, and the next launch picks everything up again. Open session browsers move to the runner's own browser first (see [The session browser](#the-session-browser)). To stop the agents too, choose **Quit and Stop Agents** in the tray: after you confirm, the runner stops gracefully, as `agent-rishi stop` does, and sessions resume where they left off on the next launch. (When the app is attached to a server it didn't start, run `agent-rishi stop` instead.)
- **Badge.** The number of things waiting on you appears on the app icon (the dock on macOS, a dot on the taskbar button on Windows, the launcher on Linux desktops that support it).
- **Notifications** are the system's own (Settings > Notifications > System notifications). Clicking one brings the window to the front on the right page. A burst of updates is one notification that updates in place rather than a stack.
- **Keep awake.** While an agent is running, Agent Rishi keeps the computer from going to sleep (the screen can still turn off). Settings > App > Keep the computer awake.
- **Open at login** (Windows, macOS): Settings > App > Open at login starts Agent Rishi in the tray when you log in.
- **Adding a project** uses the system folder picker. "Browse folders in Agent Rishi instead" opens the in-app browser if you prefer it.
- **Zoom** makes the whole UI larger or smaller in 10% steps, from 50% to 200% (View menu). The keys work even when the menu bar is hidden:

  | Action | Windows, Linux | macOS |
  |---|---|---|
  | Zoom in | Ctrl+= or Ctrl+Shift+= (Ctrl+Plus), Ctrl+Num+ | Cmd+= or Cmd+Shift+=, Cmd+Num+ |
  | Zoom out | Ctrl+- or Ctrl+Shift+-, Ctrl+Num- | Cmd+- or Cmd+Shift+-, Cmd+Num- |
  | Actual size (100%) | Ctrl+0, Ctrl+Num0 | Cmd+0, Cmd+Num0 |

- The window remembers its size, position and zoom (also after a reload or a restart).
- **If the window can't load.** A page that fails to load is tried again once the server answers, and a window whose page crashed reloads itself. If that doesn't help (or the page crashes twice within 30 seconds), the window shows a short recovery page instead of a blank screen: choose **Help > Retry Loading Agent Rishi** (on Windows and Linux, press Alt to show the menu bar). Retrying never replaces the server the app started, and never starts a second one beside a server that is still running. If the app's server stops unexpectedly, a dialog offers **Restart** or **Quit**.
- **Help > Export Diagnostics** saves a small JSON report of recent process exits (the app's server, the window's page and the app's helper processes) and why the app quit, to attach to a bug report. It holds only fixed reasons, exit codes and signal names: no logs, paths, addresses, tokens or settings. The app keeps the last 100 of these in `~/.agent-rishi/logs/desktop-diagnostics.json`.

### Links

The app registers `agent-rishi://` links:

| Link | Opens |
|---|---|
| `agent-rishi://` | Home |
| `agent-rishi://inbox` | The inbox |
| `agent-rishi://session/<id>` | A session |
| `agent-rishi://project/<id>` | A project |
| `agent-rishi://settings/<section>` | A settings page, e.g. `agent-rishi://settings/about` |

Opening a link while Agent Rishi runs brings the window to the front on that page; otherwise it starts Agent Rishi there. Only one copy of the app runs per data folder.

## The session browser

In the desktop app the browser panel is a real browser: each tab of a session's browser is a native browser view laid over the panel, not a streamed picture. Scrolling, text selection, typing (including with an input method), the right-click menu, `<select>` pop-ups and drag and drop all work as in any browser, at full frame rate. Agents drive the same tabs with the same tools, and the **Agent is acting** chip shows while they do.

- **The toolbar** works as with the streamed view: address bar, back, forward, reload, tabs, dev servers, **New tab** and **Close browser**. **⋯ › Inspect** opens DevTools for the page (also F12, or Ctrl+Shift+I; Cmd+Option+I on macOS). The page always has the panel's size, so the device-size presets are only offered for the streamed view.
- **Keys** typed into the page stay in the page, except Agent Rishi's own shortcuts (the command palette, panel and sidebar toggles, Alt+1 to Alt+6, and the rest with Ctrl/Cmd or Alt), which still reach Agent Rishi. F5 or Ctrl+R reloads, Alt+Left and Alt+Right go back and forward (Cmd+[ and Cmd+] on macOS).
- **Menus over the page.** A native view is drawn on top of the window, so while a menu, a dialog, the command palette or a tooltip overlaps it, the view steps aside and a still picture of the page takes its place until the menu closes. Notifications move to the bottom left while a native view is on screen.
- **Each session is separate.** Every session has its own cookies and storage, kept in memory and dropped when its browser closes, as in the runner's browser. Pop-ups and links that open a new window become tabs of the same session.
- **What a page may do.** Pages can copy to the clipboard and nothing else: no camera, microphone, location, notifications or devices. They can't open `file://`, `chrome://` or `devtools://` pages. Downloads go to your Downloads folder (a file is never overwritten) and a notification tells you when one finishes. Programs, installers, scripts and disk images are never saved, and one session can save at most 25 files or 1 GB; only common documents, images, media, archives and data files are saved. A session has at most 50 tabs. A mail or phone link opens your app only after you say so.
- **Who gets a native browser.** A session's browser opens on native views when it is opened from the app's window, or by an agent while the app is running. Opened from a plain browser tab or a phone, it opens in the runner's own browser (the streamed view). An open browser keeps its kind until it closes. A phone or browser tab watching a native session sees it streamed, fitted into its screen; it never resizes the page in the app.
- **Quitting the app** moves each open tab of a session to the runner's own browser, at the same address and with its cookies, so agents can carry on. Anything typed into a page and not saved is lost. If the app crashes, the tabs reopen at their last address, without cookies. After you open the app again, those sessions stay on the streamed view; browsers opened from then on are native.
- **Settings › App › Native browser** (on by default) switches native views off for browsers opened from then on; they use the streamed view instead.

## Updates

The desktop app updates itself from GitHub Releases, following **Settings > General > Updates**:

- **Notify me** (default): Agent Rishi checks on start and every 6 hours (only the release metadata is fetched). The update banner offers the new version with **What's new**, **Update now** and **Later**. **Update now** downloads it with progress, then stops the runner gracefully (as `agent-rishi stop` does), installs the update and starts the new version; running sessions resume where they left off.
- **Install automatically**: new versions download in the background and install when you quit Agent Rishi (or right away with **Restart now** in the banner, or **Restart to update** in the tray).
- **Off**: no checks.

**Settings › About** says what the last check found, with **Check now** and **Update now**.

Notes:

- **Versions up to 0.12.7 never looked for updates,** whatever the setting said, and About showed "Update checks are off". Install 0.12.8 or newer once by hand, over the old version; your data stays. From then on the app finds new versions by itself.
- **Each edition asks its own release repository.** The base edition's is this one. While that repository is private, the app can't see its releases: About says so, and you install new versions by hand.
- The npm self-update (`agent-rishi update`, side-by-side versions in `~/.agent-rishi/app`) is off in the desktop app; the app replaces itself instead. If the app attached to a server you started with `agent-rishi`, the banner is about that npm install, and the app updates itself on its own (with a notification and the tray menu).
- macOS needs an app signed with a Developer ID to update (see [Unsigned builds](#unsigned-builds)). The Debian package updates through the downloaded `.deb` (it asks for your password); the AppImage replaces itself.
- If an update fails, the banner shows why, with **Retry**. You can always install a newer release by hand over the old one.

## Where things live

| What | Where |
|---|---|
| Your data (database, settings, worktrees, logs) | `~/.agent-rishi` (shared with `agent-rishi`; `AGENT_RISHI_HOME` or `--home` to change it) |
| The same for the editions | `~/.agent-rishi-solo` and `~/.agent-rishi-enterprise`, in place of `~/.agent-rishi` in every row here |
| The app's own profile (window state, cookies, cache) | `~/.agent-rishi/desktop` |
| Session browser cookies and storage (native views) | In memory only, per session; gone when the session's browser closes or the app quits (after the hand-off) |
| Downloads from the session browser | Your Downloads folder |
| App logs | `~/.agent-rishi/logs/desktop.log` and `desktop-server.log` (Help > Show Logs) |
| Exit diagnostics | `~/.agent-rishi/logs/desktop-diagnostics.json` (Help > Export Diagnostics saves a copy) |
| Claude Code support (installed on first use) | `~/.agent-rishi/deps` |
| The app itself | Windows: `%LOCALAPPDATA%\Programs\Agent Rishi`; macOS: `/Applications/Agent Rishi.app`; Linux: wherever you keep the AppImage, or `/opt/Agent Rishi` for the `.deb` |
| Downloaded updates | Windows: `%LOCALAPPDATA%\agent-rishi-updater`; macOS: `~/Library/Caches/agent-rishi-updater`; Linux: `~/.cache/agent-rishi-updater`. The editions use `agent-rishi-solo-updater` and `agent-rishi-enterprise-updater` |

Claude Code support (the Claude Agent SDK) is not part of the app: on first use it is downloaded from the npm registry into `~/.agent-rishi/deps`, checked against its published checksum, without needing npm.

Uninstalling the app leaves `~/.agent-rishi` alone; delete it yourself to remove your data.

## Command line

The app accepts a few options (for example in a shortcut):

```text
Agent Rishi [--home <dir>] [--port <n>] [--hidden] [agent-rishi://...]
```

`--home` uses another data folder (a separate, independent Agent Rishi), `--port` picks the port for a server the app starts, and `--hidden` starts in the tray.

## Security

The window shows only the local server's UI: it is sandboxed and isolated from Node.js, the page gets a small, typed bridge for notifications, the badge, the folder picker and links, and every call is checked in the app. Navigation away from the local server is blocked; other links open in your browser. The window's session adds Agent Rishi's Content-Security-Policy to everything the server sends, so the UI loads images, scripts and connections only from Agent Rishi even with a server that doesn't send it (see [Markdown from agents and GitHub](security.md#markdown-from-agents-and-github)). The page may use notifications, the microphone (dictation) and the clipboard, and nothing else.

A server on another computer gets less, since its page is that computer's: it can't read the clipboard, open the folder picker or place native browser views, and the microphone is asked for, once per server each time the app runs. The app sends a saved sign-in, or this computer's install token, only to a server that has proved it holds the same one, so another program on the port learns nothing. A tunnel over SSH counts as open only once `ssh` says so. When you switch servers, the last choice wins and the one before stays connected until the new one answered.

 The app never opens a debugging port: the runner reaches a session's native browser views through a separate connection for that session (127.0.0.1 only, a random secret per session, refused for web pages), which sees only that session's tabs and never the Agent Rishi window. The views are sandboxed, have no access to Node.js or the app's bridge, and use a separate in-memory profile per session, never the window's own (which holds Agent Rishi's sign-in). Everything else is as described in [Security](security.md): loopback only by default, the per-install token, no telemetry.

## Phones and tablets

**Settings › Network access** works the same in the desktop app as with `agent-rishi`: set a password, switch it on, and scan the QR code with your phone. Switching it on or off moves only the server's web listener; the window, the tray and running agents carry on. The app's own window always uses this computer's address and the install token. See [Phones, tablets and network access](remote-access.md).
