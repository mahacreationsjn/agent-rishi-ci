import { z } from "zod";

/** Runner-assigned tab id, unique within a session's browser context (`t1`, `t2`, ...). */
export const BrowserTabId = z.string().min(1).max(100);
export type BrowserTabId = z.infer<typeof BrowserTabId>;
