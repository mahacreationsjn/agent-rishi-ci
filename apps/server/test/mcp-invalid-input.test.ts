import { FactoryFileIssueRequest } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { invalidInputMessage } from "../src/mcp/registry";

describe("invalidInputMessage", () => {
  it("explains when a missing required argument was swallowed into another text argument", () => {
    const args = {
      title: "Show more stats in README Usage",
      type: "docs",
      summary:
        'The README\'s Usage section shows only mean and median. …</summary>\n<parameter name="acceptanceCriteria">["README Usage section has an example for …", "npm test still passes."]',
    };
    const parsed = FactoryFileIssueRequest.safeParse(args);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const message = invalidInputMessage("factory_file_issue", parsed.error, args);
    expect(message).toBe(
      [
        "Invalid input for factory_file_issue, nothing was done:",
        "- acceptanceCriteria is missing because its text ended up inside summary; end summary before it and send acceptanceCriteria as its own argument.",
        "Fix the arguments and call `factory_file_issue` again.",
      ].join("\n"),
    );
    expect(message).not.toContain("npm test still passes");
  });

  it("explains the same when the markup uses a namespace prefix", () => {
    const args = {
      title: "Show more stats in README Usage",
      type: "docs",
      summary:
        'The README\'s Usage section shows only mean and median.\n<antml:parameter name="acceptanceCriteria">["example added"]',
    };
    const parsed = FactoryFileIssueRequest.safeParse(args);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const message = invalidInputMessage("factory_file_issue", parsed.error, args);
    expect(message).toBe(
      [
        "Invalid input for factory_file_issue, nothing was done:",
        "- acceptanceCriteria is missing because its text ended up inside summary; end summary before it and send acceptanceCriteria as its own argument.",
        "Fix the arguments and call `factory_file_issue` again.",
      ].join("\n"),
    );
    expect(message).not.toContain("example added");
  });

  it("leaves a missing argument without parameter markup unchanged", () => {
    const args = {
      title: "Show more stats in README Usage",
      type: "docs",
      summary: "The README's Usage section shows only mean and median.",
    };
    const parsed = FactoryFileIssueRequest.safeParse(args);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const message = invalidInputMessage("factory_file_issue", parsed.error, args);
    expect(message).toBe(
      [
        "Invalid input for factory_file_issue, nothing was done:",
        "- acceptanceCriteria: Invalid input: expected array, received undefined",
        "Fix the arguments and call `factory_file_issue` again.",
      ].join("\n"),
    );
  });

  it("leaves markup naming an argument that is already present or unknown unchanged", () => {
    const args = {
      title: "Show more stats in README Usage",
      type: "docs",
      summary:
        'Body <parameter name="title">foo</parameter> <parameter name="doesNotExist">bar</parameter>',
    };
    const parsed = FactoryFileIssueRequest.safeParse(args);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const message = invalidInputMessage("factory_file_issue", parsed.error, args);
    expect(message).toBe(
      [
        "Invalid input for factory_file_issue, nothing was done:",
        "- acceptanceCriteria: Invalid input: expected array, received undefined",
        "Fix the arguments and call `factory_file_issue` again.",
      ].join("\n"),
    );
  });

  it("leaves a nested missing field unchanged", () => {
    const schema = z.object({
      note: z.string(),
      meta: z.object({
        owner: z.string(),
      }),
    });
    const args = {
      note: 'Text with <parameter name="owner">alice</parameter>',
      meta: {},
    };
    const parsed = schema.safeParse(args);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const message = invalidInputMessage("test_nested", parsed.error, args);
    expect(message).toBe(
      [
        "Invalid input for test_nested, nothing was done:",
        "- meta.owner: Invalid input: expected string, received undefined",
        "Fix the arguments and call `test_nested` again.",
      ].join("\n"),
    );
  });
});
