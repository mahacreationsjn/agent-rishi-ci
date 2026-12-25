import { type BrowserWindow, dialog } from "electron";

/** Ask whether the page of a server on another computer may listen (dictation). */
export async function askMicrophone(window: BrowserWindow, origin: string): Promise<boolean> {
  const { response } = await dialog.showMessageBox(window, {
    type: "question",
    title: "Agent Rishi",
    message: "Let this server use your microphone?",
    detail: `${origin} is not this computer. While it is shown it could listen at any time, not only when you dictate. Agent Rishi asks again the next time it starts.`,
    buttons: ["Allow", "Don't Allow"],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}
