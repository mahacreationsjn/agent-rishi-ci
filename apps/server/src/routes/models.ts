import { SetModelCapabilityRequest } from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody } from "./validate";

/**
 * `/api/models` (`docs/foundation.md` §5): the model profiles, the catalog of known models with
 * their capabilities under the active profile, and the owner's own capability changes. The
 * active profile is chosen through the settings (`models.profile`).
 */
export function modelRoutes(s: AppServices) {
  return new Hono()
    .get("/catalog", (c) => c.json(s.models.catalog()))
    .get("/profiles", (c) => c.json(s.models.profiles()))
    .get("/policy", (c) => c.json(s.models.policy()))
    .put("/capabilities", jsonBody(SetModelCapabilityRequest), (c) =>
      c.json(s.models.setCapability(c.req.valid("json"))),
    );
}
