import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { launchPage } from "../src/open-browser";

describe("opening the browser", () => {
  it("gives it a page of the user's own that goes on to the launch URL, not the token", () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-open-"));
    const url = "http://127.0.0.1:4317/?token=secret</script>";
    const page = launchPage(home, url);
    expect(page.startsWith("file:")).toBe(true);
    expect(page).not.toContain("secret");
    const text = readFileSync(fileURLToPath(page), "utf8");
    expect(text).toContain("location.replace(");
    expect(text).not.toContain('</script>"');
    if (process.platform !== "win32")
      expect(statSync(fileURLToPath(page)).mode & 0o777).toBe(0o600);
  });
});
