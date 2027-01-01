# Usage and costs

Agent Rishi keeps a ledger of every turn's usage across every provider, project and kind of work, and turns it into reports you can trust: each figure says where it came from.

Open **Usage** in the sidebar.

![The usage report](images/usage-reports.png)

## The ledger

Every turn records a **usage delta**, computed from the provider's own numbers (Claude reports cumulative session totals, so Agent Rishi stores the per-turn difference; OpenCode reports every model call with its tokens and cost, so a turn is their sum, subagents included):

- input, output, cache-read and cache-write tokens, and reasoning tokens where reported;
- cost in USD;
- the session, project, provider, the connection it ran on (or the CLI's own sign-in), model, role (orchestrator, PM or agent), who started it, the automation (if any) and the time.

The ledger lives in your local database, never anywhere else.

**Small jobs** on the utility model (session titles, follow-up suggestions, read-aloud summaries, handoff summaries, the factory's issue sorting) are in the ledger too: one row per job, with the tokens and the model its CLI reported, priced like any other usage, on the CLI's own sign-in, with the project the job was for and no session. A job that failed after its CLI reported what it used counts as well. A CLI that reports no counts (OpenCode's text generation does not) records nothing: an unknown is never an estimate or a 0.

## Honest cost labels

| Label | Means |
|---|---|
| **Reported** | The provider returned a USD cost for the turn |
| **Estimated** (shown with ≈) | Tokens multiplied by the price table for that model |
| **API-equivalent** | You're on a subscription login (claude.ai, ChatGPT, Cursor or a Google login in Gemini CLI): this is what the same work would cost on API credits, not what you're billed |

The billing mode comes from how each CLI reports its login: API keys and console accounts are pay-per-token; claude.ai, ChatGPT and Cursor logins are subscriptions (a Cursor API key bills your Cursor plan too). Gemini CLI's Google login counts as a subscription; its Gemini API key and Vertex AI logins pay per token. OpenCode reports how each of its providers is connected (API key, OAuth, environment).

### The price table

Agent Rishi bundles list prices for current Claude, OpenAI and Gemini models and Sarvam's own two models, taken from the providers' pricing pages (each row says when it was checked). Sarvam called its prices introductory through the end of 2026; on 1 January 2027 its page still listed them, so check it if your Sarvam bill matters. Open **Prices** on the Usage page to see them and to add or override a model's price; your entries win over the bundled table. Turns whose model has no price and no reported cost are counted as **unpriced**, so a missing price never hides spend silently.

A Claude Code alias (`fable`, `opus`, `sonnet`, `haiku`) is reported and priced as the model it stands for now (`opus` is Opus 5.5), so a session started on the alias and one started on the full id add up in one row.

OpenCode usually reports each turn's cost itself. OpenCode's free models (`opencode/…-free`) count as zero. When it reports none for a provider it has no prices for, OpenCode model ids such as `anthropic/claude-opus-5-5` and `openai/gpt-5.5` are priced from the Claude and OpenAI rows; other vendors' models are unpriced unless you add a price for the full id under provider `opencode`.

Sarvam also serves open-weight models (DeepSeek, GLM, Kimi and others). Other providers use the same ids at other prices, so those are unpriced until you enter Sarvam's price. A budget with **Stop** on holds a cloud model that has no price, because it couldn't count it: enter its price first. The same goes for the limits a team or a role declares, and for the factory's budgets in USD. Models on your own computer or private network go on.

Cursor bills through your Cursor plan and reports no prices, so its turns show the token counts and context use the CLI reports (when it reports them) and count as **unpriced**. Add a price under provider `cursor` if you want an estimate, or if a budget with Stop on should let them run.

Gemini CLI and Antigravity CLI report each turn's tokens but no cost. Their Gemini models are priced from Google's standard rates (Gemini 4 Carbon and Argon at the rates from 1 December 2026, and Gemini 3.8 and 3.6 Flash turns from 1 January 2027 on at the higher rates that start that day); Antigravity CLI's Claude models (`claude-opus-4-6-thinking`) are priced as Claude's. Other models count as **unpriced** until you add a price under provider `gemini` or `antigravity`.

## Reports

- **Range:** today, 7, 30 or 90 days, or a custom range, in your timezone.
- **Totals:** cost, tokens, cache hit rate, average cost per session and per merged PR. The daily average divides by the days in range that had any use.
- **Daily spend chart**, stacked by **provider**, **connection** (each API-key connection by name, or a CLI's own sign-in), **model**, **project**, **role** or **started by**, in cost or tokens. **Click a bar** to drill into the sessions behind it.
- **Breakdown table** for the chosen dimension: share of spend, cost, tokens, turns and sessions.
- **Top sessions** by cost.
- **Automation and factory spend**, per automation, with small jobs as their own part. Under **started by**, small jobs are the **Small jobs** line. They are in the totals, but not in the session counts or among the top sessions.
- **Export CSV** of the ledger rows in range.

### In context

- Each **session header** shows its cost and tokens; each **turn footer** shows what that turn took.
- Each **project page** has a spend card (today, 7 days, this month).
- **Images made with an API key** are in the ledger too, at an estimated $0.25 each, and count toward budgets: a budget that has stopped its scope stops them as well. Images from a plan's own allowance cost nothing here.
- **A runner in a container, or on a WSL or SSH target, is not believed about money.** What it reports counts for its own session only, figures no turn could reach are dropped, and it says nothing about a provider's limits or sign-in: those come from the runner on this computer.
- The **factory budget meter** reads from the same ledger, so the factory's limits and your reports always agree.
- The factory panel's **Scorecard** shows the cost per merge of each builder and reviewer, by provider and model, from the same ledger and with the same labels (see [the scorecard](software-factory.md#the-scorecard)).

## Rate limits

Agent Rishi records each provider's limit status as the provider reports it: Claude's 5-hour and weekly windows, Codex's rate-limit snapshots, and Antigravity CLI's quota windows from `agy usage --json` (read without spending quota). When Antigravity CLI ends a turn with its quota-reached notice instead of an RPC error, Agent Rishi treats the turn as a `usage_limit` failure with the reset countdown parsed from the notice (or without a reset time when omitted), so automatic retries, provider availability and factory builders wait as they do for other providers. The Usage page shows how much of each window is used and when it resets. When a window reaches **85%** (configurable) you get an inbox item, before you hit the wall.

## Budgets and alerts

Add budgets on the Usage page:

- **Daily** or **monthly**, in USD.
- **What it counts:** all projects or one, every role or one (orchestrator, project manager, agent), and every connection or one (an API-key connection, or a CLI's own sign-in). With **each session on its own**, the limit applies to every session separately.
- A **warning** share (default 80%) and the limit itself. Crossing either raises an inbox item and a notification, once per budget and period. Spend that goes straight past the limit between two checks raises only the limit's item.
- **Stop:** a budget added now has Stop on. Reaching its limit holds new sessions and messages in its scope and asks you in the inbox to raise the limit, allow the rest of the period, or keep it stopped. Budgets saved before Stop existed have it off; turn it on from the list.
- **Small jobs count** towards the budgets of their project and of their CLI's sign-in, as an agent's work, and towards no budget of each session on its own. Once a budget with Stop is spent, a small job in its scope is skipped, as when no utility model is available; it never fails a turn.

To hard-stop autonomous work on spend today, use the [factory's daily budget](software-factory.md#settings-and-limits).

## Where it's stored

| | |
|---|---|
| Ledger | `~/.agent-rishi/agent-rishi.db` |
| Prices, budgets, warning level, timezone | `~/.agent-rishi/usage-settings.json` |

## API

The local API (install token as a bearer token) exposes the same data: `GET /api/usage/report?from=YYYY-MM-DD&to=YYYY-MM-DD` (optional `projectId`, `provider`, `connection` as `connection:<id>` or `sign-in:<cli>`, `model`, `role`), `GET /api/usage/export.csv`, `GET /api/usage/limits`, `GET /api/usage/budgets`, and `GET` / `PUT /api/usage/settings`.

`PUT /api/usage/settings` takes all of the settings (prices, budgets, warning level, timezone) with the `revision` they were read at, and is refused (`409 settings_changed`) if they changed since. Budgets can also be changed one at a time, each with the `revision` it was read at (`GET /api/usage/budgets` returns the revision its budgets were read at): `POST /api/usage/budgets` (no revision, as it overwrites nothing; Stop on unless said), `PATCH /api/usage/budgets/:id`, `DELETE /api/usage/budgets/:id?revision=` (a whole number), `POST /api/usage/budgets/:id/limit`. Once Stop is in effect, `POST /api/usage/budgets/:id/allow` allows the rest of a period, and a budget that stopped work is answered with `POST /api/inbox/:id/budget` (`raise` with `limitUsd`, `allow`, or `keep`).
