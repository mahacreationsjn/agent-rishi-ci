import { extname } from "node:path";

/**
 * What a page in a native view may do outside the browser. The page, or an agent driving it, needs
 * nobody's click for either: open the mail or phone app, and save files.
 */

/** How long links to other apps are ignored after the user said no. */
const REFUSED_MS = 5 * 60_000;

/** The longest link to another app the question can show whole. */
const MAX_LINK = 1_000;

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
    // All of it is shown before it is opened, so a longer one isn't.
    if (url.length > MAX_LINK) return;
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

/**
 * What pages may save: documents, pictures, sound, video, data, source text and archives. Anything
 * else may be, or start, a program somewhere (`.msc`, `.library-ms`, `.mobileconfig`, …).
 */
const ORDINARY = new Set(
  // Documents. Office files that can hold macros (.docm, .xlsm, .xll, …) aren't here.
  (
    ".pdf .txt .md .markdown .rtf .doc .docx .odt .xls .xlsx .ods .csv .tsv .ppt .pptx .odp .epub .tex .log .ics .vcf " +
    ".png .jpg .jpeg .gif .webp .avif .bmp .tif .tiff .ico .svg .heic .psd .ai .eps .fig .sketch .drawio " +
    ".mp3 .wav .ogg .oga .opus .m4a .aac .flac .mid .midi .mp4 .m4v .webm .mov .mkv .avi .srt .vtt " +
    ".json .jsonl .ndjson .geojson .xml .yaml .yml .toml .ini .sql .sqlite .db .parquet .wasm .map .har .diff .patch " +
    ".html .htm .css .scss .ts .tsx .jsx .vue .svelte .go .rs .java .kt .c .h .cpp .hpp .cs .swift .proto .graphql " +
    ".woff .woff2 .ttf .otf .zip .gz .tgz .tar .bz2 .xz .zst .7z .rar .glb .gltf .stl .obj .pem"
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
    const type = extname(filename.replace(/[. ]+$/, "")).toLowerCase();
    if (type && !ORDINARY.has(type)) return `${type} isn't one of the ordinary file types`;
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
