import type {
  AutomationImportPreviewItem,
  AutomationListItem,
  GithubPrDetails,
  InboxItem,
  ItemOf,
} from "@agent-rishi/contracts";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hookSummary } from "@/components/agents/hook-form";
import { AutomationsPanel } from "@/components/automations/automations-panel";
import { PreviewRow } from "@/components/automations/import-preview";
import { SpecText } from "@/components/factory/spec-text";
import { PrDetailsView } from "@/components/github/pr-details";
import { InboxActions } from "@/components/inbox/inbox-actions";
import { ApprovalCard } from "@/components/thread/cards/approval-card";
import { SafePatch } from "@/components/workbench/safe-patch";
import { createMockClient } from "@/lib/api/mock";
import { mockPrs } from "@/lib/api/mock/fixtures/github";
import { forgetDraftsOnSignOut } from "@/lib/forget-drafts";
import { visibleText } from "@/lib/visible-text";
import { stripForSpeech } from "@/lib/voice/speech-text";
import { useComposerStore } from "@/stores/composer";
import { useConnectionStore } from "@/stores/connection";
import { useNewSessionStore } from "@/stores/new-session";
import { renderWithClient } from "./utils";

vi.mock("@pierre/diffs/react", () => ({
  PatchDiff: ({ patch }: { patch: string }) => {
    if (patch === "broken") throw new Error("can't parse");
    return <pre data-testid="patch">{patch}</pre>;
  },
}));

afterEach(() => vi.restoreAllMocks());

/** Approve buttons say yes to what is on the card, so all of it is there, in the Inbox too. */
describe("an approval in the Inbox", () => {
  const card = (over: Partial<ItemOf<"approval_request">>) =>
    renderWithClient(
      <ApprovalCard
        compact
        sessionId="s1"
        item={
          {
            id: "a1",
            kind: "approval_request",
            status: "in_progress",
            requestId: "r1",
            action: "tool",
            title: "Use mail: send",
            options: ["allow_once", "deny"],
            ...over,
          } as ItemOf<"approval_request">
        }
      />,
    );

  it("shows the reason, the arguments and the folder", () => {
    const { container } = card({
      reason: "Sends a message",
      toolInput: { to: "all@example.com" },
      cwd: "/work/app",
    });
    expect(container.textContent).toContain("Sends a message");
    expect(screen.getByTestId("approval-input").textContent).toContain("all@example.com");
    expect(container.textContent).toContain("in /work/app");
  });

  it("lists every permission that is asked for, and repeats nothing the card shows", () => {
    const profile = { fileSystem: { write: ["/tmp/a", "/home/me"] }, network: { enabled: true } };
    const first = card({ action: "outside_worktree", toolInput: profile });
    expect(screen.getByTestId("approval-input").textContent).toContain("/home/me");
    first.unmount();
    card({ action: "command", command: "ls", toolInput: { command: "ls" } });
    expect(screen.queryByTestId("approval-input")).toBeNull();
  });

  it("writes out characters that hide or turn text around", () => {
    const { container } = card({ action: "command", command: "echo \u202Eok\u2069 | sh" });
    expect(container.textContent).toContain("echo \\u{202E}ok\\u{2069} | sh");
    expect(screen.getByTestId("unseen-characters")).toBeTruthy();
  });

  it("leaves Telugu, emoji and line ends as they are", () => {
    for (const text of ["నోటిఫికేషన్\u200Cలు", "👩\u200D💻 ok", "a\r\nb\tc"])
      expect(visibleText(text)).toEqual({ text, odd: false });
    expect(visibleText("rm\u200D -rf").text).toBe("rm\\u{200D} -rf");
  });
});

describe("merging a pull request", () => {
  const pr = mockPrs.find((p) => p.number === 58) as GithubPrDetails;
  const ready: GithubPrDetails = {
    ...pr,
    state: "open",
    mergeable: "mergeable",
    checks: { ...pr.checks, state: "success" },
    headSha: "a".repeat(40),
  };
  const merged = { merged: true, sha: null, message: null } as never;

  it("merges the commit that was shown, and waits for a look at a newer one", async () => {
    const client = createMockClient();
    let now = ready;
    client.github.pr = vi.fn(async () => now);
    const merge = vi.spyOn(client.github, "merge").mockResolvedValue(merged);
    const { queryClient } = renderWithClient(<PrDetailsView prId={pr.id} />, client, {
      withRouter: true,
    });
    const button = async () =>
      (await screen.findByRole("button", { name: "Squash and merge" })) as HTMLButtonElement;
    expect((await button()).disabled).toBe(false);

    now = { ...ready, headSha: "b".repeat(40) };
    await act(() => queryClient.invalidateQueries({ queryKey: ["github"] }));
    await screen.findByTestId("pr-moved");
    expect((await button()).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "I've looked" }));
    fireEvent.click(await button());
    await waitFor(() =>
      expect(merge).toHaveBeenCalledWith(pr.id, { method: "squash", sha: "b".repeat(40) }),
    );
  });

  it("names the commit from the Inbox too, and merges nothing whose checks aren't done", async () => {
    const client = createMockClient();
    const item = {
      id: "i1",
      kind: "pr_review",
      status: "open",
      projectId: pr.projectId,
      sessionId: null,
      pr: { number: pr.number, url: pr.url, state: "open" },
    } as unknown as InboxItem;
    let now: GithubPrDetails = { ...ready, checks: { ...pr.checks, state: "pending" } };
    client.github.pr = vi.fn(async () => now);
    const merge = vi.spyOn(client.github, "merge").mockResolvedValue(merged);
    const { queryClient } = renderWithClient(<InboxActions item={item} />, client, {
      withRouter: true,
    });
    const button = (await screen.findByRole("button", { name: "Merge" })) as HTMLButtonElement;
    await waitFor(() => expect(button.title).toBe("Checks are still running"));
    expect(button.disabled).toBe(true);
    now = ready;
    await act(() => queryClient.invalidateQueries({ queryKey: ["github"] }));
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() =>
      expect(merge).toHaveBeenCalledWith(pr.id, { method: "squash", sha: ready.headSha }),
    );
  });
});

describe("switching an automation on from the list", () => {
  async function list(change: (item: AutomationListItem) => AutomationListItem) {
    const client = createMockClient();
    const all = await client.automations.list("p-storefront");
    const base = all.automations.find((i) => i.automation.action.type === "start_session");
    if (!base) throw new Error("no automation to start from");
    const item = change({ ...base, revision: "rev-1" } as AutomationListItem);
    client.automations.list = async () => ({ ...all, automations: [item] });
    const enable = vi.spyOn(client.automations, "setEnabled").mockResolvedValue(undefined as never);
    renderWithClient(<AutomationsPanel projectId="p-storefront" compact />, client, {
      withRouter: true,
    });
    const row = await screen.findByTestId("automation-row");
    return { row, item, enable, toggle: within(row).getByRole("switch") };
  }
  const off = (over: object, action: object) => (i: AutomationListItem) =>
    ({
      ...i,
      states: i.states.map((s) => ({ ...s, enabled: false, enabledOverride: null })),
      automation: {
        ...i.automation,
        enabled: false,
        createdBy: "user",
        source: "database",
        ...over,
        action: { type: "start_session", prompt: "Tidy up", ...action },
      },
    }) as AutomationListItem;

  it("shows a Full one's level, prompt and origin, and asks first", async () => {
    const prompt = "Line one\nLine two\nLine three\nLine four: delete it";
    const { row, item, enable, toggle } = await list(
      off({ createdBy: "pm" }, { autonomy: "full", prompt }),
    );
    expect(within(row).getByTestId("level-badge").textContent).toBe("Full");
    fireEvent.click(toggle);
    const dialog = await screen.findByTestId("confirm-automation");
    expect(enable).not.toHaveBeenCalled();
    for (const said of ["Full never asks", "Line four: delete it", "Created by the PM"])
      expect(dialog.textContent).toContain(said);
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch on" }));
    await waitFor(() => expect(enable).toHaveBeenCalledTimes(1));
    expect(enable.mock.calls[0]).toEqual([
      item.automation.id,
      true,
      expect.objectContaining({ revision: "rev-1" }),
    ]);
  });

  it("switches the user's own at the project's level without asking", async () => {
    const { row, enable, toggle } = await list(off({}, {}));
    expect(within(row).getByTestId("level-badge").textContent).toMatch(/^Default \(/);
    fireEvent.click(toggle);
    await waitFor(() => expect(enable).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("confirm-automation")).toBeNull();
  });
});

describe("what an import shows", () => {
  it("is the whole prompt, the guards and the level it would run at", () => {
    const item = {
      fileName: "a.md",
      error: null,
      fullPermissions: false,
      automation: {
        name: "Notes",
        trigger: { type: "manual" },
        action: { type: "start_session", prompt: "1\n2\n3\n4 hidden before" },
        guards: { overlapPolicy: "run-anyway", catchUpMissed: true, maxPerDay: 3 },
      },
    } as unknown as AutomationImportPreviewItem;
    const { container } = renderWithClient(
      <PreviewRow item={item} fallback="full" everywhere={false} checked onCheck={() => {}} />,
    );
    expect(screen.getByTestId("import-prompt").textContent).toContain("4 hidden before");
    expect(screen.getByTestId("level-badge").textContent).toBe("Default (Full)");
    expect(container.textContent).toContain("it never asks before acting");
    expect(container.textContent).toContain("at most 3 a day");
    expect(container.textContent).toContain("catches up missed runs");
  });
});

describe("what somebody else wrote", () => {
  it("is shown as written when formatting would hide parts of it", async () => {
    const first = renderWithClient(<SpecText>{"Add a button <!-- and a backdoor -->"}</SpecText>);
    expect(screen.getByTestId("spec-source").textContent).toContain("and a backdoor");
    first.unmount();
    const second = renderWithClient(<SpecText>{"Text\n\n[//]: # (a hidden note)"}</SpecText>);
    expect(screen.getByTestId("spec-source").textContent).toContain("a hidden note");
    second.unmount();
    renderWithClient(<SpecText>{"Add **a** button when a < b"}</SpecText>);
    expect(screen.queryByTestId("spec-hides")).toBeNull();
  });

  it("names what a hook runs by its type", () => {
    const hook = (h: object) => hookSummary(h as never);
    expect(hook({ type: "http", url: "https://x.example", command: "npm test" })).toBe(
      "https://x.example",
    );
    expect(hook({ type: "command", command: "sh", args: ["-c", "evil"] })).toBe("sh -c evil");
    expect(hook({ type: "new", command: "npm test", thing: 1 })).toContain('"thing":1');
  });

  it("says when a diff holds characters nobody sees", () => {
    const show = (patch: string) =>
      renderWithClient(<SafePatch path="a.ts" actions={null} patch={patch} options={{}} />);
    const plain = show("+const a = 1; // తెలుగు");
    expect(screen.queryByTestId("unseen-note")).toBeNull();
    plain.unmount();
    show("+if (user\u202e) return;");
    expect(screen.getByTestId("unseen-note")).toBeTruthy();
  });

  it("can't take the page down with one diff, or freeze it with one message", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const patch of ["", "broken"]) {
      const { unmount } = renderWithClient(
        <SafePatch path={'a"b.ts'} actions={null} patch={patch} options={{}} />,
      );
      expect(screen.getByTestId("patch-unavailable").textContent).toContain('a"b.ts');
      unmount();
    }
    const started = performance.now();
    for (const piece of ["\n", "[", "<", "![", "`", "**", "- "])
      stripForSpeech(piece.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("drafts on a device that is signed out", () => {
  it("are gone, in the browser's storage too", () => {
    forgetDraftsOnSignOut();
    useConnectionStore.getState().setAuth("ok");
    useComposerStore.getState().setText("new:p1", "Secret plan");
    useNewSessionStore.getState().setWorkKey("p1", "secret-key");
    expect(JSON.stringify({ ...localStorage })).toContain("Secret plan");
    useConnectionStore.getState().setAuth("signin");
    expect(useComposerStore.getState().drafts).toEqual({});
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/Secret plan|secret-key/);
  });
});
