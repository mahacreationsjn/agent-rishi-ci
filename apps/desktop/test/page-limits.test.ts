import { describe, expect, it } from "vitest";
import { DownloadLimits, ExternalLinks } from "../src/main/browser/page-limits";

describe("ExternalLinks", () => {
  it("opens another app only once the user agrees, and stays quiet after a no", async () => {
    let answer = false;
    let asked = 0;
    let now = 0;
    const opened: string[] = [];
    const links = new ExternalLinks({
      ask: async () => {
        asked++;
        return answer;
      },
      open: (url) => opened.push(url),
      now: () => now,
    });
    await Promise.all([links.request("mailto:a@b.c"), links.request("mailto:a@b.c")]);
    await links.request("tel:1");
    expect([asked, opened]).toEqual([1, []]);
    now = 6 * 60_000;
    answer = true;
    await links.request("tel:1");
    expect([asked, opened]).toEqual([2, ["tel:1"]]);
    // Longer than the question can show: not even asked.
    await links.request(`mailto:a@b.c?body=${"x".repeat(2_000)}`);
    expect(asked).toBe(2);
  });
});

describe("DownloadLimits", () => {
  it("refuses programs, and more than the session's share", () => {
    const limits = new DownloadLimits();
    const programs = ["a.exe", "A.EXE. ", "x.pdf.lnk", "i.dmg", "r.sh"];
    // Types a list of programs would miss.
    const others = ["a.msc", "b.library-ms", "c.mobileconfig", "d.xll", "e.py", "f.docm", "g.new"];
    for (const name of [...programs, ...others]) {
      expect(limits.refuse(name), name).toMatch(/ordinary file types/);
    }
    for (let i = 0; i < 25; i++) expect(limits.refuse(`${i}.pdf`)).toBeNull();
    expect(limits.refuse("more.pdf")).toMatch(/25 files/);
    expect(limits.take(1024 ** 3)).toBe(true);
    expect(limits.take(1)).toBe(false);
  });
});
