import { describe, expect, it } from "vitest";
import { localPath } from "../src/acp/items";

describe("paths an ACP agent names", () => {
  it("reads a Windows path written as a URL's path", () => {
    expect(localPath("/C:/Users/me/a.ts", "win32")).toBe("C:/Users/me/a.ts");
    expect(localPath("\\c:\\Users\\me", "win32")).toBe("c:\\Users\\me");
  });

  it("leaves every other path as it is", () => {
    for (const p of ["C:\\Users\\me", "/Users/me", "src/a.ts", "/c/Users"]) {
      expect(localPath(p, "win32")).toBe(p);
    }
    expect(localPath("/C:/odd", "linux")).toBe("/C:/odd");
  });
});
