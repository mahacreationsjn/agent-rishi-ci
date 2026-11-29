import { SaveProfileRequest, SetModelCapabilityRequest } from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody } from "./validate";

/**
 * `/api/models` (`docs/foundation.md` §5): the model profiles, the catalog of known models with
 * their capabilities under the active profile, the owner's own capability changes, and the
 * profile files themselves for the editor (F7c). The active profile is chosen through the
 * settings (`models.profile`).
 */
export function modelRoutes(s: AppServices) {
  return new Hono()
    .get("/catalog", (c) => c.json(s.models.catalog()))
    .get("/profiles", (c) => c.json(s.models.profiles()))
    .get("/profiles/:name", (c) => c.json(s.models.profileFile(c.req.param("name"))))
    .put("/profiles/:name", jsonBody(SaveProfileRequest), (c) =>
      c.json(s.models.saveProfile(c.req.param("name"), c.req.valid("json"))),
    )
    .delete("/profiles/:name", (c) => {
      s.models.removeProfile(c.req.param("name"));
      return c.json({ ok: true as const });
    })
    .get("/policy", (c) => c.json(s.models.policy()))
    .put("/capabilities", jsonBody(SetModelCapabilityRequest), (c) =>
      c.json(s.models.setCapability(c.req.valid("json"))),
    );
}
