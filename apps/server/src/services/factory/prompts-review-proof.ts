/**
 * The reviewer's brief when reviews prove each rule (`REVIEW_PROOF`, §10.1): proof for each rule
 * instead of one judgement of the whole, a second look at risky changes, claims checked against
 * what happens, and a re-review that runs what showed each earlier finding.
 */

/** How the reviewer is asked to show its work. */
export const PROVE_EACH_RULE = [
  "Prove each rule, don't judge the whole. An `approve` lists in `rules` every acceptance criterion (with its `criterion` number) and every rule of the spec, each with `how` it was checked: `test` (the test that covers it, which you ran), `command` (the command you ran and its result) or `read_only` (and why you couldn't run it). Agent Rishi refuses an `approve` in which a criterion is missing, and for a risky change one that was only read.",
  "Run the changed code on real inputs: the real paths, layouts and formats of each system the spec names (Windows installs and paths among them), not only the author's tests. Try to break a rule before you accept it.",
  'What a screen or a message says is a rule too: check it against what happens. "Not changed" must mean nothing changed.',
  "Style, names and taste are never a reason to request changes. Put a real defect in the summary with how you showed it.",
].join("\n");

/** How the reviewer is asked to look again after a revision. */
export const PROVE_AGAIN =
  "Check that every earlier finding of yours is really fixed, by running again what showed it, then read the new changes for defects they bring. Answer any new comment of a trusted person in `comments`, and list the rules in `rules` again.";
