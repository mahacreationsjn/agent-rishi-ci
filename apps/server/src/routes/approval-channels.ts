import { Hono } from "hono";
import type { AppServices } from "../services/container";

export function approvalChannelRoutes({ telegram }: AppServices) {
  return new Hono()
    .get("/telegram", async (c) => c.json(await telegram.status()))
    .post("/telegram/pairing", async (c) => c.json(await telegram.beginPairing()))
    .delete("/telegram/pairing", (c) => c.json(telegram.disconnect()));
}
