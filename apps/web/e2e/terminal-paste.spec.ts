import { expect, type Page, test } from "@playwright/test";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`global setup did not set ${name}`);
  return value;
};

async function api<T>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  const res = await page.request.fetch(`${env("AGENT_RISHI_E2E_URL")}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${env("AGENT_RISHI_E2E_TOKEN")}` },
    data: body,
  });
  expect(res.ok(), `${method} ${path}: ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/** Paste as the browser does, with text a page put on the clipboard. */
const paste = (page: Page, text: string) =>
  page.getByTestId("terminal").evaluate((host, data) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", data);
    host
      .querySelector("textarea")
      ?.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
  }, text);

test("pasted text runs nothing by itself", async ({ page }) => {
  await page.goto(env("AGENT_RISHI_E2E_LAUNCH_URL"));
  await page.waitForURL((url) => !url.search.includes("token"));
  const { project } = await api<{ project: { id: string } }>(page, "POST", "/projects", {
    source: { type: "local", path: env("AGENT_RISHI_E2E_REPO") },
  }).catch(async () => {
    const snap = await api<{ projects: { id: string }[] }>(page, "GET", "/snapshot");
    return { project: snap.projects[0] as { id: string } };
  });
  const { sessionId } = await api<{ sessionId: string }>(page, "POST", "/sessions", {
    projectId: project.id,
    provider: "fake",
    purpose: "Paste into a terminal",
    workKey: "e2e:terminal-paste",
    input: { text: "Hello", attachments: [] },
  });
  await page.goto(`${env("AGENT_RISHI_E2E_URL")}/sessions/${sessionId}`);
  // The page takes no shortcut before it is there.
  await expect(page.getByText("Echo: Hello")).toBeVisible();
  await page.keyboard.press("Alt+4");
  const rows = page.locator(".xterm-rows");
  await expect(rows).toContainText(/[>$#%]/, { timeout: 30_000 });

  // The end-of-paste mark is hidden in what was copied: it must not reach the shell.
  await paste(page, "echo $((20+3))-\u001b[201~line\n");
  await expect(rows).toContainText("echo $((20+3))-");
  await page.keyboard.press("Control+c");

  // Several lines: asked about where the shell would run them, or held by the shell itself.
  await paste(page, "echo pasted-$((40+2))\necho pasted-$((50+3))\n");
  const question = page.getByTestId("paste-question");
  const asked = await question.waitFor({ timeout: 3_000 }).then(
    () => true,
    () => false,
  );
  if (asked) {
    await expect(question).toContainText("echo pasted-$((50+3))");
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(rows).not.toContainText("echo pasted-");
  }
  await expect(rows).not.toContainText(/23-|pasted-(42|53)/);
});
