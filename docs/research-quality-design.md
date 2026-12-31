# Research quality for teams

> Status: **approved by the owner on 2026-12-30.** §4 to §7 are built. The acceptance run of §9 was done with the paid final reviewer (`docs/whole-flow-checks.md`): it met every condition but the first, since it had to be resumed once. It extends §9 (Roles and teams) of [the Foundation](foundation.md), so every edition gets it.
>
> It is the third of four steps the owner ordered: reliability and security are done, cost accuracy comes after.

## 1. What it is for

A team can research a question with several models. The owner must be able to trust the result without redoing the work: who answered, what they had in front of them, and what they really looked at.

A trial on 2026-12-30 (three researchers, three rounds, a final reviewer, 20 accepted reports) showed where that trust breaks:

| What happened | Measured |
|---|---|
| The final reviewer's input didn't fit its model. It lost the reports, found none, and wrote that it had read all of them | 221,317 characters of input; its context was compacted after it had opened one file |
| Three later steps of the same reviewer said they had checked the code | 0 files opened, in all three |
| Nothing recorded which model answered. A temporary recorder outside Agent Rishi proved it | 109 of 109 answered calls named the right one |
| No role could be given one exact model. A temporary model profile and routing list stood in | by hand, and undone by hand |
| Outside sources were asked for and barely used | only one vendor's own pages |
| Every step saw the same code only because the project was copied first | by hand |

**Goals**

1. A role runs on one exact provider and model, or not at all.
2. Every report says which model answered, and how Agent Rishi knows.
3. A step whose input can't fit doesn't start.
4. Every step of a run sees the same code and the same background.
5. What a report cites was really opened, and outside sources can be required.

**Not goals:** several providers in one parallel step, a ready-made research council, news through the orchestrator, a "revise" answer to an approval (all later), and what usage costs (the fourth step).

**It has failed, even if it works, when:** a report passes as checked although nobody looked, a role quietly runs on another model, or the owner reads "all three agree" as proof.

## 2. What others found

| Finding | What follows here |
|---|---|
| Debate between models often doesn't beat one model asked well, even with far more computation. Mixing different models helps ([Zhang et al., 2025](https://arxiv.org/abs/2502.08788)) | A council isn't better by itself. The acceptance test compares it with one strong model alone (§9) |
| In a debate, models move from right to wrong answers to agree with the others ([Wynn et al., 2025](https://arxiv.org/abs/2509.05396)) | Disagreements stay visible to the end. No step is asked to reach agreement |
| Models of different providers share mistakes: on one data set two models that were both wrong gave the same answer 60% of the time ([Kim et al., 2025](https://arxiv.org/abs/2506.07962)) | Agreement is never shown as evidence. Opened sources are |
| 3–13% of the web addresses that models cite never existed, and a check with a second try brought dead links under 1%, for models that use tools well ([Rao et al., 2026](https://arxiv.org/abs/2604.03173)) | Agent Rishi checks citations itself and asks again (§6) |

These are the papers' abstracts, not a full review of the field.

## 3. Approaches

| | What | For | Against |
|---|---|---|---|
| **A. Extend the team engine** (recommended) | Optional fields in role and team files, checked by the server | Reuses sessions, approvals, budgets, asking again. Old files keep working. Every team gains, not only councils | Four changes instead of one feature |
| B. A separate research engine | Its own run, rounds and storage | Free to fit research exactly | A second engine to secure and keep right. None of the trial's researchers wanted it in the end |
| C. Better instructions only | Tell roles to verify and to name their model | No code | The trial did this. The reviewer wrote that it had verified, and hadn't |

The rule behind A: **whatever the server can know, no model is asked to vouch for.**

## 4. One exact model, and proof of it

```yaml
model:
  capability: reasoning
  exact:
    source: connection:Sarvam AI   # or sign-in:claude
    model: sarvam-105b
    proof: answer                  # optional: the least that will do
```

**Choosing.** The role runs on that source and model only. When it can't (signed out, at a limit, over budget), the run waits and says so. It never falls back. The names match exactly: `sarvam-105b` isn't `sarvam-105b-conversations`. A connection goes by its unique name, as in model profiles, since its ID differs on every computer.

**Who allows it.** The model profile has the last word, in Enterprise the company's. A project's file can't widen the owner's own choice: when the agents' routing list isn't empty and doesn't hold the model, the run asks for approval before its first step and names it. The approval counts for that run.

**Knowing who answered.** Each report records the model asked for, the names that came back, and how they are known:

| `proof` | How it is known | Where it is possible |
|---|---|---|
| `answer` | Agent Rishi reads the name in the API's own answers, in the proxy that already adds the key | API-key connections that run on OpenCode (Sarvam AI, xAI, other OpenAI-compatible ones) |
| `cli` | The agent CLI says which model ran | Claude Code (in every answer), Codex (when it opens the thread and when it switches) |
| `asked` | Only what was asked for | OpenCode's own sign-in and connections without a key, Gemini CLI, Antigravity CLI, Cursor |

- A role that demands more than its source can give is refused when the team file is read, not in the middle of a run.
- It is about the role's own answers: a sub-agent that Claude Code runs on a smaller model doesn't count against it.
- An answer from any other model isn't accepted. The run stops with both names. Nothing is asked again, because the next answer would come the same way.
- An alias such as `opus` counts as the full name the CLI lists for it. A provider that answers with a dated name needs it in the file (`answersAs`).
- The proxy passes every byte on unchanged. It keeps the model's name and the token counts, never content or keys. If it can't read a name, the report says `asked`.

**Recommended use:** researchers may be `asked`, shown as such. A final reviewer needs `answer`.

## 5. Input that fits

- **Only what is needed.** An input can name fields: `inputs: [{ step: r1-design, fields: [proposal, risks] }]`. A plain step ID still means the whole report.
- **Checked before anything is spent.** An agent CLI fills about 40,000 tokens with its own instructions and tools before it sees the prompt (measured: 38,000 for Claude Code, 35,000 for OpenCode). The prompt may fill half of what is left of the model's context window; the rest is for reading and answering. A token counts as three bytes of text (measured with Claude: 3.7 for English, 3.1 for Telugu). The trial's reviewer would have been stopped (77,000 tokens, with room for 44,000 in a window of 128,000), and the researchers let through.
- **Too big:** the run waits and lists the size of each input. Nothing is shortened silently.
- **Length of a report.** A text field can have `maxChars`. A longer answer is asked again, as any answer of the wrong shape is. In the trial 5 of 12 ignored the length they were told.
- **The window** comes from the role file (`exact.context`), the connection's or CLI's list of models, or what the latest session on that model reported. An unknown one isn't guessed: the report says that the size wasn't checked.

**When the context is compacted all the same.** An earlier proposal was to refuse every compacted step. The trial's data speaks against it:

| Step | It was given | It had read itself by then | Its result |
|---|---|---|---|
| Evidence, all reports at once | 231,186 bytes | 10,328 | worthless |
| Claim check, small input | 4,676 | 205,835 | right |
| Verdict, small input | 18,029 | 200,480 | right, some of it in the wrong fields |

So: when it was given **more than it had read itself** by then, the input is what was lost, and the step isn't accepted or asked again. Otherwise the report is accepted and marked, for the next roles and on the approval card. A compaction after the answer costs nothing. (The first version of this design asked whether the step had used a tool before. The worthless one had, so that rule would have let it pass.) Gemini CLI, Antigravity CLI and Cursor don't report compaction, and the mark then says "not known".

## 6. Citations that were opened

A report field can have the type `evidence`: a list of a claim and where it comes from, a place in the project (`src/a.ts:10-20`) or a web address.

```yaml
report:
  - name: findings
    type: evidence
    minOpened: 5
    web: { min: 3, hosts: [github.com, arxiv.org] }   # at least one of each host
```

The server compares each entry with what the session's transcript shows, subagents included:

| Mark | Meaning |
|---|---|
| **opened** | A read, a search or a command showed the session those lines (all of them, when a ref names several: `src/a.ts:10-20,31`), or a tool showed it that page's text |
| **not opened** | Nothing shows that this session looked: a file name in a list, other lines of the file, an address from a search, an error page |
| **not found** | No such file or line in the project |

- Unmet minimums, and anything **not found**, are asked again with the entries named. After two more tries the run waits for the owner.
- The marks go with the report to the next roles and to the approval card. The three steps that opened nothing would have been caught here.
- **Checked against the trial's reports before it was built.** Counting reads alone would have called everything Codex cited unopened, and most of what Claude did: they look at files with commands and searches. With the lines those printed counted too, the working steps opened what they cited, and the reviewer's four steps opened none of 11.
- **A CLI's "completed" is no proof for a web page.** Claude Code says it of a page that answered 404, and Codex of an address that doesn't exist, without showing what came back. So the page's text must be there, and Codex needs Agent Rishi's browser (`use-web`). That browser counts by its own answer, once it has shown the page, not when it only went there.
- **Limits.** The check catches a role that didn't look, not one that sets out to deceive: such a role could print made-up lines with a command. Agent Rishi keeps the first part of a tool's long output, so a line further on counts as not opened. Where it can't reach the files (a project in WSL or on another computer), nothing is called not found.
- **The server fetches no address itself.** An address made up by a model could carry data out or reach something inside the network, and "opened in this session" says more than "the page exists".
- **What it doesn't prove:** that the source supports the claim. That stays the work of a critic or reviewer role, in small portions: the trial's reviewer judged 13 claims right in small steps, a deliberately false one included.

## 7. The same code and background for all

```yaml
# in the team file
code: commit
context: [docs/foundation.md, docs/security.md]
```

- **Code.** With `code: commit`, a run notes the commit it starts on, and each role works in a checkout of that commit, removed after its step. Reviews already work this way (`detachedCommit`). Uncommitted changes aren't in it, and the start says so when there are some. Without the field a team reads the project folder as today, so it can still look at work that isn't committed.
- **Background.** The files in `context` are read once, when the run starts, and given to every step, with their SHA-256 on the run. At most 20 files and 200 KB, counted into the size check of §5.
- **Refused:** a path outside the project, a file of secrets by the existing rules, and a text that holds a value from the Vault.
- **A project without Git** works in its folder, as today. `code: commit` is refused there when the team file is read.
- **A role that writes code** is refused with `code: commit` (decided while building): its work would go with the checkout. Teams with such a role read the project folder and write on their own branch, as today.
- **Agents in a clone** (a container, WSL, another computer) can have only a pushed commit, so the start asks for that.
- **Where the texts are kept:** beside the run, not in it, because a run is saved with every event. They are compared with their SHA-256 before each step.

## 8. Safety and compatibility

- Every new field is optional. A team file without them behaves as today.
- Context files and reports of other roles are data in the prompt, as inputs are today.
- Roles keep their own tools only, and their declared rights.
- Nothing is sent to a new place, and no key is read by anything that doesn't hold it today.
- An older version can't read a run that uses the new fields. Teams that don't use them aren't affected.

## 9. Order, tests and acceptance

Four pull requests, each useful alone, each with a test that fails first and a run with real models:

| | What | Size |
|---|---|---|
| 1 | One exact model and its proof (§4) | medium |
| 2 | Input that fits (§5) | small |
| 3 | Citations that were opened (§6) | medium |
| 4 | The same code and background (§7) | small to medium |

**Confirmed on 2026-12-30, with a throwaway trial and no product code:**

- Claude Code names the model in every answer. Codex names it when it opens the thread, and its protocol has a message for a switch, which the trial couldn't provoke.
- OpenCode repeats the name it was given. A stand-in API that answered under another name went unnoticed, so OpenCode's word is no proof and its sign-in counts as `asked`.
- OpenCode's side calls (the title of a conversation) go to the same model, and Agent Rishi doesn't count what they cost.
- Antigravity CLI can't open a web page in a read-only session by itself. With Agent Rishi's own browser tools (`use-web`) it can.

**Accepted when,** with the trial's question and real models:

1. The council reaches the owner's decision with nobody stepping in.
2. Every report names its model and the proof, and the final reviewer's is `answer`.
3. Sources from outside are opened: official documents, a GitHub project and a paper.
4. A false claim put in on purpose is caught.
5. One strong model alone answers the same question, and the owner sees both. If the council isn't better, the report says so.
6. Windows and Linux CI pass, and an install with a company's model profile refuses a model that profile doesn't allow.

The run with real models costs money at Sarvam, so its limit is agreed with the owner first. The price known today is an introductory one, until the end of 2026.

## 10. For the owner to decide

| | Recommended |
|---|---|
| May a researcher's model be known only as `asked`? | Yes, shown as such. Otherwise Antigravity can't take part |
| May a project's file name a model outside the owner's list? | Yes, with approval for that run |
| Refuse every compacted step? | No, only one that lost its input |
| Order | As in §9 |

Approving this design allows the trial of §9 and the first pull request's code, nothing that costs money at Sarvam.
