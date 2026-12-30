import type { RouteTarget } from "../models/routing";
import type { AnsweringModel } from "./exact-model";
import type { CitationLook } from "./team-evidence";
import type { Compaction } from "./team-input";

/** Where a role's session may run now, or what it waits for; and how that session goes. */

export type PlanningModelSelection =
  | { target: RouteTarget }
  | { status: "waiting_budget" | "waiting_model"; reason: string };
export type TeamModelSelection =
  | PlanningModelSelection
  | { status: "waiting_permission"; reason: string };
export type TeamModelObservation =
  | { state: "missing" | "pending" | "held" | "started" }
  | {
      state: "failed";
      counted: boolean;
      reason: string;
      tryOtherModel?: boolean;
      compacted?: Compaction;
    }
  | ({
      state: "finished";
      provider: string;
      report: unknown;
      compacted?: Compaction;
      /** Looks up whether the session opened what its report cites. */
      look?: CitationLook;
    } & Partial<AnsweringModel>);
