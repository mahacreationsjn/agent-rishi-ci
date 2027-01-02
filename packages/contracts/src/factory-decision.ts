import { z } from "zod";
import { Id } from "./common";

/**
 * `factory_record_decision` (§10.1): in a dark factory nobody is watching, so a factory agent
 * that would have asked the user decides from the vision instead and records the call here.
 * It reaches the user's inbox and the daily digest so they can review or override it later;
 * nothing waits on it. `needsHuman` flags the few calls that are the user's to make
 * (protected areas, a missing or self-contradicting vision, anything irreversible outside the
 * code) without stopping the loop.
 */
export const FactoryDecisionRequest = z.object({
  /** What the agent would have asked. */
  question: z.string().min(1).max(2_000),
  /** What it decided. */
  decision: z.string().min(1).max(2_000),
  /** Why, grounded in the vision. */
  reasoning: z.string().min(1).max(4_000),
  needsHuman: z.boolean().default(false),
  /**
   * The work item this decision is for, when it settles a question about one: the next builder's
   * brief carries the question and the decision. Inferred for a factory agent's own item.
   */
  itemId: Id.optional(),
});
export type FactoryDecisionRequest = z.infer<typeof FactoryDecisionRequest>;
