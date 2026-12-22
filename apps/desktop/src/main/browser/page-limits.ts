import { extname } from "node:path";

/**
 * What a page in a native view may do outside the browser. The page, or an agent driving it, needs
 * nobody's click for either: open the mail or phone app, and save files.
 */

/** How long links to other apps are ignored after the user said no. */
const REFUSED_MS = 5 * 60_000;

export interface ExternalLinksOptions {
  /** Ask the user whether the page may open `url` in its app. */
  ask(url: string): Promise<boolean>;
  open(url: string): void;
  now?: () => number;
}

/** Opens `mailto:` and `tel:` links once the user agrees, one question at a time. */
export class ExternalLinks {
  private asking = false;
  private quietUntil = 0;

  constructor(private readonly opts: ExternalLinksOptions) {}

  async request(url: string): Promise<void> {
    const now = this.opts.now ?? Date.now;
    if (this.asking || now() < this.quietUntil) return;
    this.asking = true;
    try {
      if (await this.opts.ask(url)) this.opts.open(url);
      else this.quietUntil = now() + REFUSED_MS;
    } finally {
      this.asking = false;
    }
  }
}

/** Files the system runs, or that run something, when they are opened. */
const RUNS = new Set(
  (
    ".exe .com .scr .pif .cpl .msi .msix .msixbundle .appx .appxbundle .appinstaller .bat .cmd .ps1 " +
    ".psm1 .vbs .vbe .js .jse .wsf .wsh .hta .lnk .url .reg .inf .jar .iso .img .vhd .vhdx .chm " +
    ".dll .app .dmg .pkg .command .workflow .terminal .deb .rpm .appimage .run .desktop .sh"
  ).split(" "),
);

const MAX_FILES = 25;
const MAX_BYTES = 1024 * 1024 * 1024;

/** The downloads of one session's pages: ordinary files only, and not without end. */
export class DownloadLimits {
  private files = 0;
  private bytes = 0;

  /** Why a new download is refused, or null; one that isn't refused counts. */
  refuse(filename: string): string | null {
    // Windows drops trailing dots and spaces, so `a.exe.` is `a.exe`.
    if (RUNS.has(extname(filename.replace(/[. ]+$/, "")).toLowerCase())) {
      return "it is a program or runs one";
    }
    if (this.files >= MAX_FILES) return `the session already saved ${MAX_FILES} files`;
    if (this.bytes >= MAX_BYTES) return "the session already saved 1 GB";
    this.files++;
    return null;
  }

  /** Count `bytes` more; false once the session is over its limit. */
  take(bytes: number): boolean {
    this.bytes += bytes;
    return this.bytes <= MAX_BYTES;
  }
}
