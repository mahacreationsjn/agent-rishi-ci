# Agent Rishi Foundation and editions

> Status: **approved and in force.** The Foundation and both editions are built and released; each section says what is built (**Built (F…)**) and what isn't. Open questions are in §17.

Agent Rishi grows into two editions built on one shared base:

- **Solo:** one person runs a whole company, technical and business work, with virtual agent teams. It ships for **Windows and Linux**.
- **Enterprise:** in a company, each department has one person who builds and runs their own virtual agent team for technical and development work. The company decides which models each department may use. It ships for **Linux only**.

Both need the same base, the **Foundation**, which this document designs. The editions themselves are designed later, once the Foundation is in place. Agent Rishi stays local-first: nothing here adds accounts or a hosted backend. Every agent works for one person, its owner, and can never do more than that owner allows.

## 1. Repository layout: one repository, two editions

One repository holds the Foundation and both editions:

```
packages/          Foundation: contracts, providers, vault, teams, policy, ...
apps/              server, runner, web, desktop (shared)
editions/
  solo/            Solo's templates, profiles, screens and branding
  enterprise/      Enterprise's templates, profiles, profile lock, department setup, branding
```

Rules that keep it sound:

1. **The Foundation never imports an edition.** Editions use the Foundation, never the other way round. A lint rule enforces it.
2. **Edition-specific code lives in `editions/` only.** The Foundation has no `if (edition === …)`. An edition switches features on and off and supplies defaults through one `EditionConfig` (features, built-in templates, default profiles, branding).
3. **Every change is checked against both editions** (`pnpm verify`, CI).
4. **Releases are per edition:** `pnpm release <bump> --edition solo` builds Windows (from a Windows machine) and Linux installers; `--edition enterprise` builds Linux only. `--dry-run` builds a local preview. The shared version commit and edition tag trigger the supported platform builds, which create a draft in the edition's dedicated update repository. The maintainer publishes after the workflow finishes. See [the edition instructions](../editions/README.md).

A fix to the Foundation is made once and reaches both editions. If an Enterprise copy without Solo's code is ever needed, it is exported from the same repository (the tree without `editions/solo`); development stays in one place.

## 2. Ownership and scope

Every stored thing that someone owns gets two fields now, before there is more than one person:

- `owner`: who it belongs to. In both editions today there is exactly one: the person using this install.
- `scope`: `personal`, `team` or `company`.

Secrets, connections, profiles, role templates and teams carry them. Nothing checks them across people yet; they exist so that Enterprise can later hold company-provided items (usable, not readable) without a data migration.

**Built (F4).**

- **Contracts:** `Ownership` (`owner`, `scope`), `OwnerId` (`own_` and 32 hex digits) and `LocalOwner`, all in `packages/contracts/src/ownership.ts`. `personal(owner)` gives the default for everything made today.
- **The install's owner** is made once, on the first start, and kept in the database (`install_owner`, one row). The server exposes it as `RunningServer.owner`.
- **Why the database and not a file:** a restored backup brings back the same owner as the items it holds, and Vault items are bound to their owner (§3.2).
- **Things that exist already** (projects, sessions, automations) are not changed. They belong to the install as a whole.
- **What carries the fields:** the owned kinds above, each from the step that adds it (F5 onwards).

## 3. Vault

The Vault holds the secrets agents use. **Agent Rishi puts a secret where it is needed, and hides its value in everything it stores or shows.** A connection's key never reaches the agent's commands, so the model can't see it. An environment secret has to: a command the agent runs can use it, and one that prints it shows it to the model.

### 3.1 Items

| Kind | Example | Where Agent Rishi applies it | When |
|---|---|---|---|
| `api-credential` | A model provider's API key | The environment of the session process that uses the connection, or a header the server adds | First |
| `env-secret` | A database URL, a staging token | The environment of the sessions its grants cover, on this computer; nothing else | Second |
| `login` (optional TOTP key) | A staging dashboard | Typed into the matching sign-in form by the runner's browser, never by the agent | Later |

Payment cards are not stored.

### 3.2 Storage

- Items are encrypted with AES-256-GCM in Agent Rishi's data folder. Each value's associated data binds it to its item id, owner and purpose, so a copied value doesn't decrypt elsewhere.
- Only the data key lives in the OS keychain (through the existing `SecretStore`). On Linux that means the Secret Service: the kernel's keyring, which the keychain library falls back to without saying so, is empty after a restart, so no Vault is started on it.
- A value opens only with GCM's whole 16-byte tag. A replaced or deleted value's ciphertext is wiped from the database's files (`erase.ts`); copies in database backups stay until those are rotated.
- **Fail closed.** A missing or wrong key stops the Vault; it never overwrites or re-creates data it can't read. Unreadable items can still be deleted.
- Storage sits behind an interface, so a company can later plug in its own secret manager.

### 3.3 Grants: applied automatically, still the owner's decision

- A role template (§9) lists the items its sessions may use. **Granting an item there is the owner's consent;** sessions in that role then get it without asking each time.
- A grant has bounds: which role, which project, which destination (connection, origin or MCP server) and for how long.
- A session that needs an item it wasn't granted asks in the Inbox and waits.
- Logins are used only on their saved origin (scheme, host and port), after the runner checks the real origin of the form's frame.

### 3.4 Keeping values out of everything else

- **Redaction before storage.** The event log is append-only, so a value that reached it could never be removed. The runner and the server replace every known Vault value in tool output, transcripts, notices and exports before they are stored or shown.
- Screenshots mask password fields and known values.
- No tool returns a value to an agent.
- **Audit.** Every use, grant, reveal and change is an event, without the value.
- Import from a `.env` file, and from a password manager's CSV export once `login` items exist (its rows are logins), each with a reminder to delete the file afterwards.

Agent Rishi itself can read a value while it applies it, and a website keeps what is submitted to it; the Vault keeps values away from models, logs and transcripts, not from Agent Rishi or the destination.

**Built (F5, core).**

- **Contracts** in `packages/contracts/src/vault.ts`: items (`api-credential` with a provider slug, `env-secret` with a variable name), grants, status and audit entries. Only the requests that set a value carry one.
- **Storage** (`apps/server/src/services/vault/`): the tables `vault_items`, `vault_grants`, `vault_audit` and `vault_meta`. They are not projections, so no value reaches the event log, and deleting an item removes its ciphertext. Values are sealed with AES-256-GCM, bound to item id, owner and kind. The data key is the keychain entry `vault.dataKey`, which `/api/secrets` never lists.
- **Fail closed.** Three states:
  - `ready`.
  - `locked`: the key is missing, damaged or doesn't match the items' check value. Nothing is read, made or overwritten, and the key is never re-created while items remain. Items can still be renamed and deleted; deleting the last one starts an empty Vault.
  - `unavailable`: no OS keychain, or on Linux no Secret Service. The in-memory fallbacks can't hold the key, because it would be lost on restart.

  A Linux install whose key an earlier version put in the kernel's keyring still opens until the restart that would lose it. It is `ready` with a `reason` that says so, takes no new values (`vault_key_not_kept`), and moves the key once there is a Secret Service.

  A keychain that doesn't answer (a locked one asks the user first) is waited for five seconds, so the server starts; the Vault opens when the answer comes (`key-wait.ts`).

  A value that doesn't open, for example one copied onto another item, marks only that item unreadable.
- **Restoring a backup:** on the same computer, a restored database opens with the keychain's key. On another computer it is `locked`.
- **Grants** bound role, project, destination (`connection:<id>`, `origin:<scheme://host:port>`, `mcp:<name>`) and end time. A bound left empty means any. `VaultService.use` returns a value only when a grant matches, and records both uses and refusals (`vault_grant_needed`).
- **Redaction.** Every event goes through the Vault's redactor before the event log stores it. Streamed chunks are checked at their edges too, so a value split across chunks is hidden, however small they are (`StreamTails`: at most its first three characters get through), and so is a value as JSON escapes it. The same holds for a setup command's output and the server's log, and for Agent Rishi's own tokens (`own-secrets.ts`). So is the piece of a value left where a title, an error or long output was cut (`hideCut`). Session exports also hide Vault values. A replaced or deleted value stays hidden until the server stops, because a running session may still hold it. Values must be at least 8 characters, so hiding them doesn't blank ordinary words.
- **API:** `/api/vault` (`status`, `items`, `grants`, `audit`). No route returns a value.
- **Settings › Vault (F5b):**
  - Add an API key or environment variable; rename it, replace its value, or delete it.
  - Grant it by role, project and end time.
  - Import a `.env` file (`POST /api/vault/import-env`). Each `NAME=value` becomes an `env-secret` named after it, all in one transaction. Lines left out, and variables already in the Vault, come back with the reason, never the value.
  - See the Vault's activity.
  - A locked or unavailable Vault says why and offers nothing to add.
- **Environment secrets in sessions** (`session-env.ts`):
  - A session gets each `env-secret` a grant without a destination covers by role and project, when its CLI opens. Two items with one name: the one changed last. Every use is in the activity.
  - **Not given, whatever the grant says** (`envSecretWithheld`): names that decide how programs run (`PATH`, `NODE_OPTIONS`, `LD_*`, …), and the ones that session's CLI signs in with. A project's `ANTHROPIC_API_KEY` in a Claude Code session would move it, and its bill, from the user's plan to that key. The activity says it was held back and why.
  - **Changes.** A CLI reads its environment once. A session whose secrets changed is opened again before its next turn, with its conversation; one that lost a secret while it works is closed within 15 seconds, like one that lost its connection's key.
  - **Only on this computer.** A sandbox, WSL or SSH runner gets none.
  - The runner hides every value it was given in what sessions emit, before its journal is written, until it stops. An agent CLI's own files are the CLI's: a value an agent printed can be in its conversation there.
- **A connection that lost its key** (deleted, or its grant removed or ended) shows as not verified at once, and says why.
- **Still to come:**
  - environment secrets for MCP servers (`mcp:<name>` grants);
  - CSV import from a password manager, with `login` items;
  - the Inbox request for an ungranted item;
  - `login` items.

## 4. Connections

A **harness** runs an agent (Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Antigravity CLI). A **connection** is the account it runs on: whose login or key, and who pays.

| Kind | Meaning |
|---|---|
| `subscription` | The CLI's own login, as today |
| `api-key` | A provider API key from the Vault |
| `cloud` | A cloud platform account |
| `compatible` | Any endpoint that speaks the OpenAI-compatible API, with a base URL |

### 4.1 Providers

| Provider | As an agent | Model list |
|---|---|---|
| Anthropic | Claude Code with an API key | The provider's models endpoint |
| OpenAI | Codex with an API key | The provider's models endpoint |
| Gemini | Gemini CLI with an API key | The provider's models endpoint |
| xAI | OpenCode, OpenAI-compatible | The provider's models endpoint |
| Sarvam AI | OpenCode, OpenAI-compatible; its models' tool use is checked like any other's | The provider's models endpoint |
| Local models (Ollama, LM Studio, vLLM) | OpenCode, OpenAI-compatible | The server's models endpoint |

More are added the same way.

### 4.2 Rules

- **Model names are never hard-coded.** Each connection lists its models live; providers rename and retire models often.
- **Capabilities are probed, not assumed.** A model counts as able to run agents only after a small tool-call check passes. One that didn't pass can still be picked for a session, with a warning (the owner's decision, F6c); profiles and routing (§5, §6) use the check to prefer the ones that passed.
- A connection's key reaches only the session that uses it. Agent Rishi never overwrites a CLI's own login: a key-based Codex session, for example, runs with its own private Codex home.
- Subscription connections keep working as they do today.

### 4.3 One detection, with "verified"

Today the setup checklist and the runner's `detect()` are two separate implementations that can disagree, which is how a provider can show as ready and still fail. There will be one detection, in the runner, which setup displays. Each connection reports one of three levels:

1. **configured:** installed, or a key and base URL are set;
2. **credential found:** there is evidence of a login or key;
3. **verified:** a real check passed (a protocol handshake, or a models request that costs no tokens), with the time it passed.

Only **verified** shows as ready. Gemini CLI gets its model list before a session starts, as Antigravity CLI does.

**Built (F6a).**

- **Contracts:** `ConnectionLevel` (`configured`, `credential_found`, `verified`) in `packages/contracts/src/connection-level.ts`; `ProviderStatus` and `SetupCheck` carry `level` and `verifiedAt`.
- **One detection:** the registry's `detect()` (`packages/providers/src/registry.ts`) runs each adapter's `detect()` and adds the level (`connection-level.ts`). The real check is the provider answering a models request or a session start, which costs no tokens; adapters report when it last passed for the installed copy (`verifiedAt()`), and a check made with a different login doesn't count. The runner's `provider.detect` answers with it; setup's provider rows only display that answer (`apps/server/src/services/setup/provider-checks.ts`), and the setup checks of their own are gone. `agent-rishi doctor`, and a server whose runner can't be reached, run the same detection in their own process.
- **Ready:** setup is ready only when a provider is `verified`; a signed-in provider that hasn't passed the check shows "Signed in, not verified yet". Sessions still start on it, as before.
- **Gemini CLI** lists the account's models before any session, in a short session of its own with no prompt and no `authenticate`, and only when there is evidence of a login.
- **Antigravity CLI on Linux:** its keyring entry is found through the Secret Service's item search (paths only, never the secret) and counts as `credential_found`; `verified` still needs the model listing to pass.

**Built (F6b, part 1: connections and live model lists).**

- **Contracts** in `packages/contracts/src/connections.ts`: `Connection` with provider, kind (`api-key` or `compatible`), base URL, Vault key, ownership, level, the last check and its models. The providers are `anthropic`, `openai`, `gemini`, `xai`, `sarvam-ai` and `openai-compatible`.
- **Storage:** the `connections` table. A key is never stored there, only the id of the Vault item that holds it.
- **Choosing a key** for a connection grants it for destination `connection:<id>` only. The grant shows in the Vault; removing it there stops the connection using the key. A key must be an API key for that connection's provider; an OpenAI-compatible server takes any API key, or none.
- **The check** lists the connection's models from the provider, which costs no tokens (`services/connections/model-list.ts`):
  - Anthropic: `GET /v1/models`, with `x-api-key`, paged.
  - Gemini: `GET /v1beta/models`, with `x-goog-api-key`. Only models that generate content are kept.
  - OpenAI, xAI and compatible servers: `GET /models`, with a bearer key, or no key for a local server.
  - Sarvam AI: `GET https://api.sarvam.ai/v2/models`. V2 is its OpenAI-compatible API, and it takes `api-subscription-key` or a bearer key.

  The key goes only in that request's header, to the address the owner set:
  - redirects aren't followed;
  - plain `http` carries a key only to this computer or a private network;
  - changing the address withdraws the key's grant until the key is chosen again;
  - only the connection's own grant counts, and it is checked before every page;
  - answers are read up to 4 MB;
  - model IDs that repeat the key are dropped;
  - transport errors are reported in fixed words, never in their own text.

  A check whose address or key changed while it ran is dropped. A list proves a key only when it needs one: for a connection with a key whose list arrives, Agent Rishi asks for the first page once more without the key (same address, no redirects, no auth headers). If the server refuses that keyless request (HTTP 401 or 403), the connection becomes `verified` (`verifiedBy: list`), with the time. If the server lists its models without a key, or that second request can't be answered (an error, timeout, redirect or unexpected body), the connection keeps its models and stays `credential_found`, saying to check a model to test the key — unless a model already has a passing tool-call check (or a kept one when the connection was already `verifiedBy: tool-check`). A local server without a key still becomes `verified` from its list alone. A refused key leaves it `credential_found`, a removed grant or key leaves it `configured`, and each says why; an error never contains the key. A server without a models endpoint keeps model IDs the owner adds by hand, and is verified by one of them passing the tool-call check (F6c). Connections saved before this are judged again at their next check, with no migration.
- **API:** `/api/connections` (list, create, update, delete, `check`).
- **Settings › Connections:** add a connection with a key from the Vault (or none for a local server), see its level, models and last check, add model IDs by hand, check it again, or remove it.
**Built (F6b, part 2: sessions on a connection).**

- **Starting one:** `StartSessionRequest.connectionId`. The connection must be `verified`, and the model one it lists (its first when none is named). The session runs in the connection's CLI (`connectionHarness`), and `Session.connectionId` records the connection. New session offers "Run on": a CLI's sign-in, or a verified connection and one of its models.
- **A model's limits** (`ConnectionModel.limits`): the context window and the longest answer, when the provider's model list gives them. OpenCode gets them with the session, so it compacts before the context is full and never asks for a longer answer than the model allows. Without them it asks for 32,000 answer tokens and never compacts, and a provider that counts the answer in the context window refuses the request long before the conversation itself is too big. A runner too old to know the field isn't sent it. Agent Rishi reads each verified connection's list again once a day (`connection-lists.ts`, no tokens), so a connection added before this gets its limits by itself, and a limit the provider changes is followed. A list that can't be read then changes nothing.
- **What a model is for** (`ConnectionModel.note`): when the list says a model isn't a chat model (a decision or embedding model), or must first be enabled for the organisation, Settings show that beside its failed tool-call check.
- **The key:** for every start and resume, the launcher reads the key from the Vault under the connection's own grant (`ConnectionService.sessionConnection`). The read is audited with the session. The connection is checked as it is at that moment: a connection that is no longer verified, or no longer lists the session's model, is refused, so a start that waited in the queue can't run on a changed address. The key travels to the runner in `SessionOptions.apiConnection`, which nothing stores, logs or journals.
- **Which runner:** only this computer's runner gets the key; a remote or sandboxed runner is refused. The runner must also say it can open such a session (`RunnerCapabilities.apiConnections`). An older runner would drop the connection and open the CLI on its own sign-in, so it is refused (`connection_runner_outdated`).
- **In each CLI** (`packages/providers/src/connection-launch.ts`, from each CLI's documented settings and source). Every launch pins the connection's own address and switches off inherited settings that would pick another account or endpoint:

  | CLI | How it gets the key | How its shell is kept from the key |
  |---|---|---|
  | Claude Code | `ANTHROPIC_API_KEY` and the connection's `ANTHROPIC_BASE_URL`; a gateway token and every cloud switch (Bedrock and its Mantle endpoint, Vertex AI, Foundry, Claude on AWS or Google Cloud) are emptied | `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`. That setting also drops every other variable that looks like a credential, and on Linux needs a sandbox with `socat` and leaves empty files in the home. So on Linux, and in a session that was granted environment secrets, the CLI gets a loopback proxy's address instead, like OpenCode's, and never holds the key (`claude/key-proxy.ts`). Its commands can use the service through that address while the session is open |
  | Codex | A model provider of the thread's own, with `env_key` and `requires_openai_auth = false`, so no sign-in runs and `~/.codex` isn't touched | `shell_environment_policy.exclude`, added to the names your own config lists; its stdio MCP servers get only the variables Codex passes by default. A project `.codex/config.toml` that names the key's variable, or can't be read, refuses the session |
  | Gemini CLI | ACP `authenticate` with method `gemini-api-key` and the key in `_meta`, kept in memory only; another address goes in `_meta.gateway`. A private `GEMINI_CLI_HOME` (`<home>/connection-homes/<session>/gemini`) leaves `~/.gemini` alone. A workspace or system settings file that picks another sign-in (Vertex AI, a Google login) would outrank it, so the session is refused (`connection_auth_overridden`) | The key is never in its environment; `environmentVariableRedaction` is on as well, except in a session that was granted environment secrets, which it would drop |
  | OpenCode (xAI, Sarvam AI, compatible servers) | An OpenAI-compatible provider in Agent Rishi's inline config, listing the connection's models, that points at a loopback proxy in the runner (`opencode/connection-proxy.ts`). The proxy adds the key to each request, sends it to the connection's address without following redirects, and answers 404 to anything that lacks its random path secret | The key is never in OpenCode's environment or config, so its shell commands and the stdio MCP servers it starts can't inherit it |

  Nothing writes a CLI's own login or credential store. OpenCode names the model `rishi-connection/<id>`; the runner reports it back as `<id>`, so a resume doesn't add the prefix twice. An id the connection lists exactly as it is is kept.
- **Sessions made from one:** a fork continues the same conversation, so it stays on the connection. A handoff or review is a new conversation on the CLI its dialog picks, which offers CLIs by their own sign-in. So it runs on that sign-in with that CLI's default model, even in the same CLI.
- **Changing the model:** a session on a connection changes only to another model the connection lists. The session's model picker shows just those, the server checks it, and so does the runner. OpenCode switches under the connection's own provider, so no model it could reach through a sign-in is picked.
- **Redaction in the runner:** a connection session's events have its key hidden before they reach the runner's journal or the server (`DeltaRedactor`). Streamed text is held back at the end of each delta for as long as it could still begin the key, so a key split into pieces of any size is hidden whole. Tool output's stdout and stderr count as one stream, so they keep their order. Property names are hidden too, as in a tool's JSON input keyed by the key. A command's error has the key hidden, even when the session ended while the command ran. The hiding code is in `@agent-rishi/contracts` (`redact-values.ts`), shared by the server and the runner.
- **New session:** a draft whose connection can't be used yet starts nothing and says why, so it never falls back to a CLI's sign-in. This covers a list still loading, a connection that is no longer verified, and a CLI that isn't loaded.
- **Known limits:** the CLI process itself holds the key (except OpenCode, whose proxy holds it in the runner), and anything running as the same user can read a process's memory. OpenCode's stdio MCP servers see the proxy's address in its inline config, so they could send requests through it, though they never see the key. Gemini's settings are checked when the session opens; one the agent writes later applies to its next open, which is checked again. Separating the agent's commands from the CLI's process fully needs a sandboxed runner, which is later work.
- **Still to come:**
  - Trying Claude Code and Codex live with real keys; their handling is checked against their documented settings and covered by tests. The others were tried live on 2026-11-29, with free keys and a local model:
    - Gemini CLI on a Gemini key. The key reached it over ACP only (its `GEMINI_API_KEY` was empty), and a session read a file with its tool and answered.
    - OpenCode on Sarvam AI through the connection proxy, with the bearer key, and with no key in its environment. A session read a file with its tool and answered.
    - OpenCode on a local Ollama server without a key. The session ran, but a 1.5B model answered without reading the file, though it had passed the tool-call check. The check shows a model can call a tool, not that it will use one well.
  - Removing a session's private Gemini home when the session is archived.
  - The server's own Vault redaction still checks each streamed chunk on its own (`hideFragments`). It needs the same holding back once Vault values reach agents other than through a connection.

**Built (F6c: the tool-call check).**

- **What it is** (`services/connections/tool-check.ts`): one short request that offers the model one tool, `add_numbers`, and asks it to add 17 and 25 with it. It costs a few tokens. One round only, in the API the session's CLI uses with that connection:
  - Anthropic (Claude Code): `POST /messages`.
  - OpenAI (Codex, which uses the Responses API): `POST /responses`.
  - Gemini (Gemini CLI): `POST /models/<id>:generateContent`.
  - xAI, Sarvam AI and compatible servers (OpenCode): `POST /chat/completions`, streamed as OpenCode streams it, with a bearer key as its proxy sends it. An answer that isn't streamed is read too.
- **Results**, kept with each model (`ConnectionModel.toolCheck`):
  - `passed`: a call to the tool with the right numbers.
  - `failed`: an answer without the call, another tool, other numbers, or the API refusing a request with a tool (HTTP 400, 404, 422).
  - `error`: the check couldn't tell. This covers no answer, a refused key, a limit (429), a server error, a redirect, an answer that stopped early (its token limit, or a stream with no end, even mid-call), or one that isn't the expected shape.
- **How long it waits:** 60 seconds for a provider's own API, three minutes for an OpenAI-compatible server. A local model on a CPU may first have to load into memory, which took over a minute in the live test.
- **When it runs:**
  - by itself, beside a session's first start (a fork's too) when its model has no check yet or the last one couldn't tell. It never holds up or fails the start;
  - when a session changes to such a model;
  - from **Check** beside each model in Settings › Connections, at any time.

  A resume doesn't check. Two asks for the same model at once send one request.
- **A model that didn't pass** can still be picked, with a warning (the owner's decision). New session's model list and the session's own picker label each model "not checked yet" or "didn't pass the tool-call check", and show a warning beside a picked model that didn't pass. "Run on" starts on the first model that passed. While a session's model has no check, or one that couldn't tell, its picker looks again every 10 seconds for three minutes after it opens or the model changes.
- **The key**, as for the models list (`provider-http.ts`, shared by both):
  - It is read under the connection's own grant and no other: a broader grant made for something else doesn't count (`VaultUse.grantId`). The read is audited, with the session when a start ran it.
  - It is sent only in that request's header: no redirects, answers read up to 4 MB.
  - Every outcome is in fixed words with at most the host and an HTTP status. That includes a failure while the answer is read. Nothing a server says is kept.
- **What a result belongs to:** the connection as last edited, its address, its own grant, the Vault item and that item's last change. A result is dropped if any of these changed while it ran: an edit, a removed grant, choosing the same key again, or a new value under the same item. Every result is cleared when the address or key changes. A new value entered under the same Vault item keeps the results already made, as it keeps a list's verification: a check is about the model, and **Check** runs it again.
- **Verifying a server without a models list, or one whose list needs no key:** a model that passes the tool-call check makes the connection `verified` (`verifiedBy: tool-check`). It stays verified while one of its models has a check the server answered: one that passed, or one that failed later, since such a model is still allowed. Listing it again (including **Check now** and the daily re-reading) keeps that, judged only by the models it keeps after the list updates (or is emptied). It drops back once no such model is left, for example when the model is removed by hand, or its check now can't reach the server. If a tool-call check is refused with HTTP 401 or 403 and no model of the connection has passed its check with this key, the connection is no longer `verified` and reports that the server refused the key; a single model refused while another passed changes nothing.
- **API:** `POST /api/connections/:id/models/check` with `{ model }` (the id is in the body, since ids may contain `/`).

## 5. Capabilities and model profiles

Each model is tagged with what it can do: `code-agent`, `reasoning`, `chat`, `indic`, `speech`, `image`, `video`, `utility`.

A **model profile** is a file that names the models allowed for each capability. Each install uses one profile. Solo's default profile allows everything its connections offer. In Enterprise the company writes a profile per department and can **lock** it; the lock is an Enterprise feature, the profile format is Foundation. Model pickers, role templates and routing only offer what the profile allows.

The owner decided (F7):
- A model's capabilities come from three places together: probing, the profile's patterns, and the owner's own changes in Settings.
- Profiles are YAML files with a Settings page.
- A model the profile doesn't allow is left out of pickers and refused by the server.

F7 lands in three parts:
- **F7a:** profiles, capabilities and the Settings page.
- **F7b:** enforcement at every place a model is chosen.
- **F7c:** a rule editor in Settings.

**Built (F7a: profiles and capabilities).**

- **Contracts** (`packages/contracts/src/model-profiles.ts`):
  - `Capability`.
  - `ModelSource`: a model is named by its source and its id. The source is `sign-in:<cli>` for a CLI's own login, or `connection:<connectionId>`.
  - `ModelProfile`, `ModelCatalog`, `ModelCapabilityChange`.
- **Profile files:** `<home>/profiles/<name>.yaml`. The folder is made with the data folder.
  ```yaml
  version: 1
  name: Team
  description: Only what the team agreed on.
  allow:                  # a capability, or "*" for all, and the models it may use
    code-agent:
      - source: sign-in:claude
        models: ["*"]
      - source: sarvam-ai
        models: ["sarvam-*"]
  tags:                   # capabilities given to models, besides probing and your own
    indic:
      - source: sarvam-ai
        models: ["sarvam-*"]
  ```
  - **Sources:**
    - `*`: any source.
    - `sign-in`: any CLI's own login; `sign-in:<cli>`: one CLI's.
    - An API provider such as `anthropic` or `sarvam-ai`: any connection to it.
    - `connection:<name>`: one connection, by name, since a file is shared between installs. A name two connections share matches neither, and Settings warns.
    - A rule for a connection or a provider can give a `baseUrl`. It then matches only connections at that address. Enterprise's managed profile needs it for every `connection:<name>`, and for a provider's connections that don't use the provider's own address.
  - **Models** are patterns: `*` is any run of characters, `?` any one character, and everything else is literal. Case is ignored.
  - A capability with no rule allows nothing.
- **Which profile is used:** `settings.models.profile`, a file's name, or none for the built-in profile. The built-in one allows every model for every capability and tags nothing. That is Solo's default, and it keeps today's behaviour.
- **Reading a profile safely** (`services/models/profile.ts`):
  - A file is read on every use, by its content, so an edit counts at once.
  - Only plain files directly in a real `profiles` folder are read, by a strict name. A linked folder or file isn't followed; the file is opened without following a link where the system can.
  - The file is checked through the opened handle and read from it up to 256 KB, so a file swapped or grown after a check isn't read in its place.
  - YAML aliases are capped, and repeated keys are refused.
  - Model patterns are matched without regular expressions, by a two-pointer wildcard match whose work stays within pattern length × id length.
- **Failing closed:** a chosen file that is missing, broken or invalid allows nothing, and every place says which file and why. The settings fields are never refused when the file loads, so a bad value can't make Agent Rishi reset the settings to allow-everything defaults:
  - a `profile` that isn't a string reads as a name no file can have;
  - a malformed capability change is left out on its own.
- **Capabilities** (`services/models/catalog.ts`), in this order:
  1. Probing: `code-agent` for a CLI's own models (its list, and ids added by hand in the picker), and for a connection model that passed the tool-call check.
  2. The profile's `tags`.
  3. The owner's own changes (`settings.models.capabilities`). One they add joins; one they take away goes, whatever gave it.

  Each capability keeps where it came from. The catalog also gives what the profile allows each model for.
- **API:**
  - `GET /api/models/catalog`.
  - `GET /api/models/profiles`: the files, each with its error, the built-in one, and the one in use.
  - `PUT /api/models/capabilities`: turn one capability of one model on or off. The server works out the owner's change from what probing and the profile give now, in one step. Two toggles, even from two tabs, both count. A toggle back to what the profile gives leaves no change behind, so a later profile isn't held back by it.
- **Settings › Models:**
  - Choose the profile, see its description, and see its error with how to recover (choose the built-in one).
  - Every model, by source, with its capabilities as toggles. Each toggle shows where its capability came from, or that you took it away, and whether the profile allows the model.
**Built (F7b: the profile enforced).**

- **One verdict, shared** (`packages/contracts/src/model-policy.ts`):
  - `profileAllows` and `allowsEveryModel` decide on the server and in the web alike.
  - A model id is checked by the rules.
  - A CLI's own default (no model, or `default`) is checked as the model the CLI names (`isDefault`). When the CLI names none, the default is allowed only if a rule allows **every** model of that source (`*`).
  - A profile with an error allows nothing.
- **On the server** (`ModelService.refusal` / `assertAllowed`), a model the profile doesn't allow for agent sessions is refused with `403 model_not_allowed`. The message says which model, which profile, and how to change it. It is checked:
  - when a session starts, on the provider, model and connection it will run on once defaults are resolved. Every way a session is made comes through here: the New session form, the PM's tools, role sessions, conflicts, the factory and automations;
  - for a fork, handoff or review, on the new session's model;
  - when a session changes its model;
  - by the launcher at every start and resume, on the model as it is then, so a profile changed since the session was made refuses it from then on and the session fails with the reason;
  - before each new piece of model work on a session the runner still hosts: a message or queued message, steering, and compacting. A model change waits to be applied at the next turn, so until then the runner is still on the old model (`hostedModel`, kept apart from the change). Steering and compacting are checked on that model, and so is a message when the runner couldn't take the change.
- **The launcher** checks the model as it is when the runner is asked, and asks for that same one, even if the model changed while the workspace was prepared. A connection session's automatic tool-call check isn't run for a model the profile refuses.
- **A CLI's default:** an entry whose id is the pickers' `default` names no model, so it counts only under a rule for every model (`namedDefault`).
- **Settings:** a change that sets a role's or the utility model's provider or model (not its effort alone) is judged on the settings and profile it would give, before anything is saved. Only what the change sets is judged, so an old choice a new profile refuses can still be read, other settings changed, and the profile switched back.
- **The utility model:** a candidate the profile refuses for `utility` is skipped, with a log line, and the next tried. A CLI's own utility default isn't the model it names for sessions, so it is allowed only when the profile allows every model of that CLI.
- **A role's switch at a usage limit** offers only providers where the model the role would get (its own setting there, else the provider's default) is allowed. A role is never moved to a provider its new session would be refused on.
- **Pickers** (`apps/web/src/lib/model-policy.ts`, `GET /api/models/policy`):
  - The model picker and the connection model lists in New session and in a session leave out what the profile doesn't allow.
  - The model chosen now stays, marked "Not allowed by the model profile", so a choice never vanishes from view. It is resolved on the full list, so a refused default shows as itself.
  - The utility model's picker follows the `utility` rules.
  - Picking a connection starts on its first allowed model.
  - While the profile loads nothing is left out; the server refuses regardless.
  - The policy is read again when the settings change.
- **Known limits:**
  - A session whose start the launcher refuses fails with the reason, and its first message isn't kept to send again. A start that fails any other way behaves the same.
  - A CLI can still move to another model on its own during a session. Codex can switch at the provider's request, and some CLIs keep a model from their own config on resume. What it reports is shown, but not refused mid-turn.
  - Pickers of their own (project defaults, the factory's tuning, automations' actions, the handoff and review dialogs' first choice) show the full lists; the server refuses a disallowed choice when it is used.
  - Image, speech and transcription models have their own pickers; they join through the media engines (§12).

**Built (F7c: editing profiles in Settings).**

- **Settings › Models › Profile files** lists the files. Each has:
  - **Edit**: its name, description, and rules as rows. A row is a capability (or every capability), a source (suggested from the CLIs and connections), and model patterns. The rows are in two parts: *Allowed* and *Tags*.
  - **Delete**: asks once more first. It isn't offered for the profile in use, so the choice never points at a file that is gone.
- **New profile:** a name, and the profile it starts from (the built-in one, or a file). The file name is made from the name: lowercase letters, digits, `-` and `_`.
- **A file that can't be read** opens as its error and its text, to fix by hand. The server refuses to save over it, so what couldn't be read is never replaced.
- **Starting from a file** that has an error by then is refused; the built-in profile is used only when it is the one chosen.
- **Saving** (`services/models/profile.ts`):
  - **New files:** a new file is refused if one has the name. It is linked into place, which fails if a file got the name meanwhile, so nothing is replaced.
  - **Changes:** a change is made only on the content it was read from (`digest`). The digest is checked again just before the new file is swapped in, so an edit made by hand, or in another tab, isn't overwritten; the save says to open the file again. The editor keeps its draft with the content it was made on, and reads the file afresh each time it opens.
  - **Comments:** an existing file is changed in place as a YAML document, so its comments stay, including a comment on a rules block it replaces. A new file gets a short heading.
  - **Writing:** each save goes to a temporary file in the folder that is then renamed or linked into place, so a reader never sees half of it. A changed file keeps its permissions.
  - **The same limits as reading:** a real `profiles` folder; plain files only (a link is never written through, and deleting one removes the link itself); a strict name; 256 KB.
  - **Model patterns** have no spaces or commas, so the editor's lists read back exactly.
- **Choosing a profile** that has no file (one just deleted in another tab, say) is refused; choosing the built-in one, or keeping the name already chosen, never is.
- **A limit:** Node has no file calls relative to an open folder. So the folder is checked just before each write, but something running as the owner that swapped the folder for a link in that instant isn't caught. The data folder is the owner's own, so that would take something already running as them.
- **API:** `GET`, `PUT` and `DELETE /api/models/profiles/:name` (`ProfileFile`, `SaveProfileRequest`).
- **Built (F16, Enterprise):** a department's administrator installs the root-owned profile at `/etc/agent-rishi/department.yaml`. Members can read it in Settings. The model policy ignores local profile selection and denies model calls if the managed file becomes unavailable or invalid.

## 6. Routing

Each role has an ordered list of (connection, model) choices drawn from the profile. When one is unavailable (not verified, at a usage limit, over budget) the next is used, never a provider's default by accident, and the session says why it moved. The utility model's fixed order (Claude, then Codex, then OpenCode) becomes a routing list like any other.

The owner decided (F8):
- The lists are set in Settings, one per role.
- An agent session that hits a usage limit mid-session waits for the reset, as before; routing applies when a session starts, and when a role switches on a limit.
- An empty list keeps today's behaviour: the role's provider setting, then Auto.

F8 lands in two parts:
- **F8a:** starts and the utility model.
- **F8b:** the orchestrator's and PMs' switch at a usage limit along their list, with exact choices remembered and usage limits kept per connection; and the factory's own agent choice.

**Built (F8a: routing a start).**

- **Contracts** (`packages/contracts/src/routing.ts`):
  - `RouteChoice`: a source (`sign-in:<cli>` or `connection:<id>`) and a model. A null model is the CLI's own default, only for a sign-in.
  - `RouteList`: at most 20 choices, each once.
  - `RouteSkip`, `SessionRoute`, `routeNotice`.
- **Settings:** `settings.routing.{orchestrator, pm, agent, utility}`.
  - Read loosely when the file loads: an entry that doesn't parse is left out on its own, and a bad value never resets the settings.
  - A change is checked strictly before it is saved (`invalid_routing`), so a bad edit can't quietly shorten a list.
- **Which choice** (`services/models/routing.ts`): the list is tried in order. A choice is passed over, with the reason kept, when:
  - its CLI isn't loaded, or its connection is gone;
  - its CLI isn't ready (installed, signed in, new enough), or is at its usage limit. Readiness comes from the provider availability the factory keeps, without the factory's own back-off; until the runner is there, the launch decides;
  - its connection isn't verified, or doesn't list the model;
  - for an agent role, its model didn't pass the tool-call check. One not checked yet is used, and checked at its start (F6c);
  - the model profile doesn't allow it (§5);
  - the start itself would refuse it: a container project, Read-only, plan mode, or a connection on a runner too old to open one.

  If none can be used, the start is refused with each choice and its reason (`409 no_route`).
- **A start left to settings** names no provider (or Auto), connection or model, and its project has no usable default provider. Such a start takes the routed choice exactly:
  - its model as it is (a null model stays the CLI's own default and never becomes the role's model);
  - the CLI's own effort.

  Precedence: what the start names, then the project's default (only when it can take the work now; one at its usage limit or signed out is passed over to the list), then the routing list, then the role's provider setting or Auto. An effort asked for with a start left to settings isn't used, since it may mean nothing on the CLI chosen.
- **Who goes through it:**
  - **Role sessions:** the orchestrator and PMs are started this way.
  - **New session form:** a draft with nothing picked (and no project default) shows **Routed**, previews the list's first choice that looks usable (a connection as itself), and sends no provider or model, so the server decides. Plan stays as chosen, so the server passes over a choice that can't plan. Picking a model makes it the draft's own choice.
  - **PM's `start_session`:** names no provider then either, unless the project's default is ready.
- **Says why it moved:** what was chosen and what was passed over are kept with the session's start (`SessionStartMeta.routing`). The session view shows "Started on Codex sign-in (gpt-x): Claude Code sign-in is at its usage limit until 14:00" until closed.
- **A role's provider setting** that a routing list stands in front of no longer moves a running orchestrator or PM when it changes.
- **The utility model:** a non-empty list replaces the configured provider and the fixed order. Its choices are tried in order, each with its model, the next after a failure or an empty answer. A connection choice is passed over, since a utility job runs on a CLI's own sign-in, and what is passed over is logged.
- **Settings › Providers › Routing:** a list per role.
  - Add a CLI's default or any model from the catalog, move it up or down, or remove it.
  - Models the profile doesn't allow can't be added; a CLI's own default is judged on the model it names, as the server judges it.
  - A saved choice that is gone, no longer listed or refused is marked.
  - Each change is shown at once. The list waits while it is saved, and a change the server refuses is undone.
  - A settings change that isn't a valid list for each role it names (or that sets `routing` to anything but such lists) is refused, and every list stays as it was.

**Built (F8b: usage limits along the list).**

- **Usage limits per source** (`services/models/usage-limits.ts`):
  - A turn that fails at its usage limit, in any session, marks where it ran: a CLI's own sign-in, or one connection.
  - The mark holds until the reset the provider gave plus a minute, or for an hour when it gave none.
  - Routing passes a marked source over as `usage_limit`, with its reset time. Two connections on one CLI, or a connection and that CLI's own sign-in, are judged apart.
  - A later report without a reset time never cuts a known reset short.
  - A CLI whose own sign-in is marked isn't ready, so a project default on it is passed over to the list.
  - The marks are kept in memory. After a restart a limit is met again; a CLI's own usage windows still count through provider availability.
- **The orchestrator and PMs at a usage limit:**
  - A role with a routing list moves down it: its next start passes the limited choice over, and the failed turn's message goes first to the new session. The switch is told in both chats and in the inbox, naming each choice (`Switched from Claude Code sign-in to Sarvam (sarvam-105b): …`).
  - With no other usable choice, nothing moves and the failed turn says why each choice was passed over.
  - A role whose start passed a choice over at its usage limit goes back to it on its next use, once it is the list's first usable choice again. A list edited meanwhile waits for the role's next start.
  - Choices are compared as listed (source and model), never by the model a session reports once it runs.
  - A role with no list switches by provider (§8.1), as before.
  - A switch compares where a session runs in full (CLI, connection, model), so a move to another connection or model on the same CLI is told too.
- **The factory's agents:** a build, integration, revert or scout left to Auto, with an agent routing list and no usable project default, starts on Auto so routing chooses. When no choice can be used, the work waits with the reasons, instead of starting on a provider the list doesn't name. A provider set in the factory's settings is used as before.
- **Known limits:**
  - A start that waits in the queue keeps the choice made when it was asked for (except a routable start held by a budget or stopped by a budget while queued, which routes again when released).
  - An agent session that hits a usage limit mid-session waits for the reset (the owner's decision).
  - As with the provider switch (§8.1), a limit met while a message is still being delivered doesn't switch the role.
  - The factory's own back-off after a failed start isn't part of routing's readiness.

## 7. Policy: kinds of actions that always need a person

Approvals today classify commands, file access and fetches. The Foundation adds action kinds that, at every autonomy level, need the owner's approval (§11.2 levels still apply to everything else):

| Kind | Examples |
|---|---|
| `money` | Anything that pays, transfers, buys or refunds. Agents never move money themselves |
| `outbound-message` | Email, chat or social messages to people |
| `publish` | Posting content, releasing, publishing packages |
| `deploy` | Changing a running service or server |
| `secret-use` | Using a Vault item outside its grant |
| `destructive` | Deleting data that can't be recovered |

Tools declare the kind of what they do; integrations (§11) must declare it to be enabled.

The owner decided (F9):
- Only tools the owner declares have a kind; nothing is guessed from a tool's name.
- Shell commands keep today's rules, with no new command kinds.
- Agent Rishi's own tools (pull requests, issues, comments in the project's repository) are part of the work and have no kind.
- Only the owner approves a declared action: never the policy at any level, a project manager, or an earlier "allow for this session".
- While any are declared, a provider that can't make a declared tool ask first runs no sessions.

F9 lands in parts:
- **F9a:** the rules, owner-only approvals, the rules on every session, and Claude Code.
- **F9b:** the providers that can't enforce them run nothing while any are declared; the ACP agents' approvals know declared tools.
- **F9c:** Codex's own startup closes in time; OpenCode's rules, ready but not yet relied on.
- **F9d:** Codex, once it can be checked live (it needs a paid sign-in): its `approval_mode` settings can still be overridden by the user's own Codex config or decided by its auto-review.
- **F9e:** declaring kinds in Settings, and the kind shown on approval cards and in the Inbox.

**Built (F9a: the rules and owner-only approvals).**

- **Contracts** (`packages/contracts/src/action-kinds.ts`):
  - `ActionKind`: the six kinds above.
  - `ToolKindRule`: an MCP server as the agent CLI names it, one of its tools or `*` (every tool of it), and a kind. Names match exactly, case included. A rule for a tool wins over its server's `*`. Agent Rishi's own server (`agent-rishi`) can't be given one.
  - `ApprovalRequestItem.actionKind`: the kind of the call an approval is about.
- **Settings:** `settings.policy.toolKinds`, at most 500 rules, each server and tool once.
  - Read loosely when the file loads: a rule that doesn't parse is left out on its own.
  - A change is checked strictly before it is saved (`invalid_tool_kinds`), so a bad edit can't quietly drop a declared tool.
- **Owner-only approvals:** a call to a declared tool asks at every level, Full included, before anything a session allowed earlier.
  - Its approval offers Allow once and Deny only, and says why ("… is a money action. Only you can approve it, one call at a time.").
  - The runner refuses an approval of it that isn't the owner's, or is for the session (`invalid_answer`); the request stays open. Anyone may deny it.
  - A project manager can't approve it (it can't approve any approval). An unattended session's ask is denied as other asks are.
- **The rules on every runner:**
  - Each runner keeps one set (`runner.toolKinds`). Every session it runs follows them from its next tool call, and every session it opens starts with them, one that was opening when they changed included.
  - A change is sent to every connected runner at once, and to a runner again whenever it (re)connects. Pushes to a runner go one at a time, each with the rules as they are when it goes, so a late one never puts older rules back.
  - Each start, turn and steered message carries a fingerprint of the rules as the server has them (`toolKindsDigest`). A runner with other ones refuses it before doing anything (`tool_kinds_stale`); it is sent the current rules, and the work goes again. So nothing starts, begins a turn or takes a message on older rules, after a runner restart, a missed change or a start that raced one.
  - A runner too old to keep them (`RunnerCapabilities.toolKinds`) gets no work while any are declared (`tool_kinds_unsupported`).
- **Providers:**
  - **Claude Code:** its PreToolUse hook sees every tool call, including ones Claude Code's own allow-lists allow, so a declared tool always reaches Agent Rishi's approval. A tool is matched on its whole `mcp__<server>__<tool>` name against each rule's server, so a server named with `__` is found too. That name can't tell `team`'s tool `mail__send` from `team__mail`'s `send`, so a server's `*` also covers servers named `team__…`: it asks more, never less.
  - **Fake:** a third-party tool (`mail: send_email`, `[mail]` in a message) for tests.
  - Other providers take the rules but don't enforce them yet (F9b, F9c).
- **Known limits:**
  - Only Claude Code enforces the rules so far (F9b stops the others while any are declared).
  - A turn already running on a runner that couldn't be reached when the rules changed follows them once the runner reconnects, or from its next turn.
  - Declaring a kind needed a settings change through the API or the settings file until F9e, which added the editor.
  - Integrations (§11) declaring their own kinds come with F13.

**Built (F9b: the providers that can't enforce them).**

- **Which providers enforce them:** `ProviderCapabilities.toolKinds`. Claude Code and Fake do. The others don't yet:
  - Codex: F9d.
  - OpenCode: its sessions can still run a declared tool without asking (see F9c).
  - Gemini CLI: it can run an MCP tool without asking when its server is trusted in a trusted folder or the tool is on its own allow-list, and it ignores Agent Rishi's admin policy when the machine has system policies, so its asks can't be relied on.
  - Antigravity and Cursor: their permission requests don't say which MCP server and tool they are about, and Cursor's allow-list skips Agent Rishi.
- **The others run nothing while any are declared** (the owner's decision). The runner refuses, with what to do (`tool_kinds_unenforced`):
  - to start a session on such a provider, or send it its first message when the rules were declared while it opened (the session is closed);
  - to begin a turn, steer, or compact on one, checked again right before the provider gets it;
  - to fork one's conversation, or run a utility job on one (it could reach the user's MCP servers).
  - When the rules are declared, every session on such a provider is stopped as a stop from the app stops it (its checks, browser and leftover processes too), whatever it is doing, and its utility jobs are aborted. Its next message is refused. A session that was opening is closed before it is hosted, leaving nothing behind.
  - Utility jobs, forks and compactions carry the rules' fingerprint too, so a runner that missed a change takes none of them until it has the rules.
  - Routing passes such a provider over ("It can't make the MCP tools you declared kinds for ask you first").
- **ACP agents' approvals** (`AcpPolicy`), ready for when one can be relied on:
  - A declared tool is recognised only from the server and tool the agent itself reports (its vendor fields, `AcpToolState.mcp`), never from a name or title the model wrote, and never for a command, an edit or another builtin kind.
  - It asks the owner at every level, before any earlier session allowance, and is refused in a read-only session as any MCP tool is. The agent's own handler for a request never answers it.
- **An approval asked before its tool was declared** (Claude Code, ACP): once the tool is declared, only the owner's one-time approval is taken; any other answer is refused and the card stays open.

**Built (F9c: Codex closes in time; OpenCode's rules).**

- **Codex closes in time:** a session closed while app-server starts shuts it down before any thread or turn, and is checked again right before a turn, a compaction, and a turn sent again after its thread was reopened. A utility job aborted while it starts (its handshake included) closes app-server at once and starts no turn.
- **The runner:** the same rules pushed again (a reconnect) change nothing; a provider whose own rules must change too is waited for, and a session whose provider doesn't take them is stopped.
- **OpenCode's rules, ready but not relied on:** `ProviderCapabilities.toolKinds` stays off, so OpenCode runs nothing while any are declared.
  - Built and checked live on OpenCode 2.4 (a scripted chat server and a test MCP server, at Full): the session's own rules get an `ask` for each declared tool, named as OpenCode names MCP tools (`<server>_<tool>`, `<server>_*` for every tool), and `execute` denied, which turns Code Mode off so each MCP call is a permission request of its own. Agent Rishi's policy recognises the tool from that name and takes only the owner's one-time approval. A declared tool asked, a refusal kept it from running, and the owner's approval ran it, for a server Agent Rishi adds and one in the project's own config, declared before the session started or while it was open.
  - Not relied on yet, because OpenCode can still let a call through without asking: an "Always allow" the user saved in OpenCode itself (a project-scoped allow rule), a plugin that turns an ask into an allow, and a child (subagent) session that keeps the rules it was created with.

**Built (F9e: declaring kinds in Settings, and the kind on approvals).**

- **Settings › Autonomy › Actions only you approve:** the declared tools, each with its kind, and a row to declare one: an MCP server (the servers the agent CLIs have are offered, any name can be typed), a tool or `*` for every tool, and what it does.
  - It says which providers ask first and which run nothing while any are declared, from what each provider reports (`ProviderCapabilities.toolKinds`).
  - Each declaration or removal is one change the server makes to the list as it is stored (`POST /api/settings/tool-kinds`, `ToolKindChange`): two editors never save over each other, and entries the loose reading leaves out (a malformed one, past 500) are kept. Declaring one already declared is refused (`tool_kind_exists`).
  - A declaration is checked as the server checks it (both names, at most 200 characters, once each, never Agent Rishi's own server) before it can be added. A refused change shows the saved list again and keeps the draft to correct. Nothing can be edited before the saved declarations have loaded.
- **Approval cards** (in the session and in the Inbox, which shows the same card): a declared tool's card shows its kind in place of the action, offers only Approve and Deny, and says only the owner can approve it, one call at a time (the Inbox's compact card says so in a line of its own).
  - A Claude Code card already open when its tool is declared is shown again that way (`item.updated`).

## 8. Usage and budgets

- Prices per model and connection: API connections show actual spend, subscriptions an "API-equivalent" estimate, as today.
- Spend is broken down by role, team, project and connection.
- **Budgets** per run, role, team, project and everything, daily or monthly (teams with F11; see the owner's decisions below). Reaching one stops new work there and asks in the Inbox.
- The known usage errors are fixed here, since budgets depend on them: missing prices for Codex and Antigravity models, the opus alias, and the daily average.

The owner decided (F10):
- Budgets count everything the reports count: API spend and the API-equivalent estimate of subscription work.
- Reaching a budget stops new sessions and new messages (and steering) in its scope; a turn already running finishes.
- The Inbox asks with three choices: raise the limit, allow the rest of this period, or keep it stopped. A new period starts work again by itself.
- Budgets are per run (a session for now, a team run with F11), role, project and everything, each daily or monthly. Team budgets and spend by team come with teams (F11).

The owner decided (F10b):
- Each budget has a **Stop** switch. Budgets saved before F10b keep alerting only (off); a new one starts with it on.
- While a Stop budget covers a turn, a cloud model with no price is held too, since the budget couldn't count it. Models at an address on this computer or a private network, and OpenCode's own sign-in, which reports its costs, go on.
- A generated video's likely cost is set aside before the job is sent ($5 when it isn't known), and a session has at most 10 unfinished videos.
- The checks after a turn (tests, lint) still run, since they cost no model use; the repair turn they would send stops.
- A turn waiting on the owner's answer or approval may finish once answered; the next message stops.
- Utility jobs (titles, summaries, follow-up suggestions, the factory's intake) are counted in the ledger and the budgets but never stopped (F10c).
- Work a budget stops is kept and runs later, all of it: starts, messages, the factory's work, automation runs, the PM's and orchestrator's wakes, retries and recovery. It lands in stages; Stop takes effect only once the last stage is in.
- A budget can also name a connection (an API key, or a CLI's sign-in). Routing then passes a stopped connection over to the next choice and says why (§6).

F10 lands in these parts:
- **F10a:** the usage errors, and spend by connection.
- **F10b:** budgets that stop work and ask in the Inbox, in four stages (the plan below):
  - **F10b1a:** the budget model and its versioned settings, the evaluator and the gate, the enforcement switch (off), stop episodes and the Inbox item, and the web's budget editor and Inbox card;
  - **F10b1b:** operation ids and receipts, claims, held messages, compactions and starts of sessions, starting again, and routing, still behind the switch;
  - **F10b2:** the factory;
  - **F10b3:** the PM's and orchestrator's wakes, asks and role messages, role switches and replacements, and automations (triage included);
  - **F10b4:** recovery, reconnects, retries, the checks loop and late answers; then the switch is turned on and Stop takes effect.
- **F10c:** utility jobs' usage in the ledger, counted but never stopped.

F10b must cover, so nothing is left behind:
  - scopes: run (a session), role, project, connection and everything, each daily or monthly (§8 above);
  - every way new work starts or continues, checked when it is asked for and again when it runs, with work a budget holds kept to run later rather than dropped (a turn already running finishes):
    - a session's start, whatever starts it: the New session form, the PM's tools, role sessions, the factory, automations, forks (whose provider call comes before the launch), handoffs (whose summary comes before the launch) and reviews; a start saved as queued behind a conflict and launched later by the lifecycle hook;
    - a message: sent, queued and delivered later from the outbox (after a turn, or a reconnect), **Send now** steering a turn, delivery that reopens an archived session or resumes one the runner no longer hosts, and an `ask_user` answer sent as a new message;
    - steering and compacting;
    - work that replays itself: restart recovery's continuation (`sendNow`), timed auto-retry, the Inbox's retry, and a role's switch at a usage limit that starts a new session with the last message;
    - the checks loop after a turn: its repair turn is a message and stops; its commands run (the owner's decision);
    - answers to a waiting turn (`session.respond`, from the API, the Inbox or an unattended approval) are taken, so the turn finishes (the owner's decision);
  - routing (§6) passing over a connection its budget has stopped, saying why, as it does at a usage limit; the F8b known limit "Budgets (F10) aren't checked yet" goes then;
  - the Inbox item with its three choices, and work starting again when a new period begins or the limit is raised;
  - how the factory's own daily budget and the existing alert-only budgets fit with budgets that stop work;
  - what spend means at the moment of a check: the ledger is priced again with the current prices, so a new or changed price can move a period's spend without a new turn; unpriced tokens count $0; periods follow the usage timezone; today's alert check waits 1.5 seconds after usage arrives;
  - the Stop switch, and budgets saved before it alerting only;
  - utility jobs (titles, summaries, handoff summaries, follow-up suggestions, read-aloud summaries, the factory's intake) never stop (F10c counts them).

**Plan (F10b: budgets that stop work).** Revised after three reviews.

*The budget and its settings*

- **A budget** (`UsageBudget`, in `usage-settings.json`) keeps its id, period (daily or monthly), limit, warning share and on/off, and gains:
  - `role`: one role, or every role (null);
  - `connection`: `connection:<id>` or `sign-in:<cli>`, the `connection` dimension's keys and mapping (`sourceKey`), or every connection (null). Usage recorded as `unknown` counts for a budget of every connection, never for one naming a connection;
  - `perRun`: the limit applies to each session on its own, per period;
  - `stop`: reaching the limit stops new work. A budget in the file without it reads as `false` (alert only, so budgets saved before F10b keep alerting); the editor and the API's "add a budget" set it `true`.

  Null is "any". Every field must match: a project budget never counts projectless work (the orchestrator), an all-projects one does. A run budget counts a session's turns in the period, archived sessions included; a new session starts at zero, a resumed one keeps what it spent.
- **A period** is identified by its first day and the timezone it was counted in. A timezone change starts new periods: allowances, stop episodes and caches of the old one no longer apply.
- **Allowances** (the owner's "allow the rest of this period") are kept by the server, never by the editor: one per budget, period and, for a run budget, session, so allowing one session under a run budget never unlocks another. An edit to a budget's scope or period drops its allowances.
- **Changes are atomic and versioned.** Usage settings carry a revision. `GET /api/usage/settings` returns it; `PUT` sends the revision its draft was read at and is refused with `409 settings_changed` if the file changed since, and it can't touch allowances or stop episodes. Budget operations (add, update, remove, allow, raise) and the Inbox's answers go through one serialized compare-and-write. The budget editor and the prices dialog keep the revision of the data they were opened on, keep the draft on a conflict and let the owner try again on fresh data; usage settings and budget queries are fetched again after an Inbox answer or a budget's state change.

*The gate*

- **`BudgetGate.check(target)`**, synchronous, for a target (project, role, connection key, and the session or none), returns every budget that is on, has `stop`, matches, is at or past its limit in its current period and isn't allowed, in a stable order, so clearing one shows the next. Each decision uses one clock reading and one settings snapshot.
- **Spend** is what reports show: the ledger priced with today's prices (a reported figure, else the estimate, unpriced tokens $0), on the ledger's first-usage day, filtered to exact local days after the padded UTC query. The gate, budget statuses and warnings share one evaluator.
- **Cost of checking:** per budget, period and (run) session, sums are kept up to date from each committed ledger change (an upsert's difference, the backfill included) under a ledger generation, and recomputed in full when prices or the timezone change; entries are bounded and dropped when their period ends. So a check never prices a month of turns again. The 1.5-second alert delay is for notifications only.
- **The enforcement switch** (server-side, on by default since F10b4): while off, the gate holds nothing, routing passes nothing over for a budget, no stop is shown or asked about in the Inbox, alerts are raised as today, and the editor shows that enforcement is disabled. A test saves `stop: true`, crosses the limit with the switch off, and checks that alerts, routing and every dispatch work as before.

*Admitting work*

- **The dispatch boundary:** work is admitted when the server hands its command to the runner (`session.start` with or without a prompt, `session.send`, `session.steer`, `session.compact`, `provider.fork`) or makes a model call of its own (a connection's first tool-call check, F6c, at its outbound request). That check waits with its launch: it runs only once the launch is admitted, and a hold records no failed check and logs nothing as an error. The gate is checked synchronously right before each, after every await before it (the workspace, pending configuration, tool-kind sync), and again on each retry of the command (a resume after `unknown_session`, a removed worktree or sandbox, a reopened thread).
  - A command handed over is admitted: a runner waiting for a checkpoint before calling the provider isn't stopped, and turns admitted can go past a limit by usage not yet reported.
  - Side effects (cancelling checks, counting a checks round, claiming a role's notice, setting a session running or reopening it) move behind admission where they can. Where they can't, a late hold undoes them: the status, `endedAt` and `archivedAt` as they were.
- **Claims:** one claim per operation and per session is shared by every path that dispatches (send, Send now, the queue's flush, the lifecycle hook, the release sweep, reconnects). Right before dispatch the claim checks the operation still exists, so a withdrawal during preparation wins.
- **Operation ids and receipts:** every dispatched operation has a stable id (a message's delivery id; a new one for starts, with or without a prompt, compactions and forks) that it keeps through retries, reopens and resumes; the runner client's per-attempt request id is separate. The runner records a receipt for the id before it calls the provider, and keeps a fork's result with it. After a lost reply or a reconnect, the server asks the runner for the receipt (`operation.status`): with one, the operation ran and isn't sent again (a fork's result is taken from it); without one, from a runner that kept running, it didn't run and is sent again; from a runner that restarted, it is judged by the journal (a delivery event, a started turn) and, when that can't tell, kept pending and shown as "couldn't tell whether it ran", never sent twice on its own. The gate decides whether work may run now; receipts decide whether it already ran.

*Held work is stored, never dropped*

- **Every held operation** has a persisted ordering key (one sequence across starts, messages and compactions), who asked for it (the owner, a PM, the orchestrator, an automation run, a factory item and stage, an Inbox item), an idempotency key, and the budgets that hold it. Its owner's link to it is saved in the same step that holds it, before the source (a conflict, a triage item, a scheduler tick) is settled.
- **Messages** stay in the session's outbox at their place, marked held. `send`, Send now and steering answer `queued` with `heldBy` (the budget and why). Send now keeps its original row; if the running turn ends before release, that same row goes as an ordinary message, never a second copy. `flushOutbox` neither removes a held row nor counts it as a failed delivery.
- **Compacting** asked for while held is stored as a pending compaction in the session's queue, in order with its messages, and runs when released once it is the head of the queue (messages behind it don't refuse it, as they refuse a compaction asked for directly). `CompactSessionResponse` gains `held` with `heldBy`, and the web says "Compaction held by budget …" instead of "Compacting". The factory's compaction waits the same way.
- **Starts** keep a pending-start record in the session's start metadata, with conflict blockers and budget holds apart, so a start can wait on either or both:
  - The record keeps what the launch needs until it is accepted: the input and attachments, the workspace, a handoff's or review's brief (a handoff's summary is a utility job and runs at once), and for a fork its request, or once `provider.fork` has succeeded its token and fork point, so a later hold never forks twice or from a newer turn.
  - A start held only by a budget is never a blocker for other queued work. When released it goes through conflict admission again before it launches.
  - The session shows why it waits: "Held by budget …" or "Queued behind running work", in its details, Now/Next and triage.
  - `start`, `fork`, `handoff` and `review` answer with the queued session and `heldBy`. A fork, handoff or review is judged on the new session (its project, the agent role, its connection). A start launched later (`startQueued`) is checked at `open` and goes back to waiting with its record instead of failing.
  - A send or compaction held while reopening an existing session keeps that session and its pending operation; it is not a new start.
- **Conflicts:** **Join** is a message to the session joined, judged on that session's scope; **Skip** settles at once; **Wait** and **Force** hold the start with its record, and the conflict item is settled in the same step.
- **Stopping or withdrawing** works as today: Stop on a waiting session cancels its start; `dropQueued` and removing a queued message withdraw it.

*Starting again*

- **Triggers:** a settings or price change; an allowance or raised limit; a budget turned off, edited or removed; committed usage that lowers spend (a turn's report corrected); a new period (a timer for the next local midnight in the usage timezone, set again after each run and on a timezone change, also when no usage arrives); the server starting and a runner reconnecting, each after its own reconciliation; a project unarchived.
- **The sweep** (`BudgetRelease.sweep`) reads every held start, held compaction and session with held messages from the database, not only hosted or listed sessions. It takes the oldest eligible operation by its ordering key, keeps each session's queue order (a newer operation of a session never overtakes an older blocked one) and its steering behaviour, and skips what is still blocked. It uses the shared claims; wakes that arrive during a pass are coalesced into one more pass. It is also woken when a busy session settles or a withdrawn head leaves eligible work behind it.
- **Eligibility** is the rule delivery uses: an agent session reopens if archived and resumes if the runner no longer hosts it; a retired role's held work moves to its replacement as its queue does today; an archived project's work waits until it is unarchived.
- **Owners release their own work:** factory work through the factory's admission (F10b2), role work through its wake (F10b3), automation runs through their run (F10b3), recovery and retries through their own records (F10b4). A generic flush never sends their work around those checks.

*Routing (§6)*

- Routing gets a typed `budget` outcome (`RouteSkipReason`), not `unsupported`: a choice whose connection a budget has stopped is passed over, naming the budget, like a usage limit; usage-limit fallback works as today.
- A usable project default is checked too, since it can be taken before the list.
- When every usable choice is stopped by a budget, the start is held as a routable start with each choice's reason, and routed again when released.
- A stop that doesn't name a connection (its project, role or run) holds the start itself whatever routing would choose, Auto starts with an empty list included.
- A start that names its target (or a pinned one) holds on that connection; a routed start whose choice becomes stopped before dispatch is routed again.
- The same applies to role starts and the factory's agent choice. Utility routing is exempt.
- The §6 note about a start waiting in the queue keeping its choice is updated to say this.

*The Inbox*

- One open `budget_stop` item per **stop episode**: a budget, period and (run budgets) session, and each time its stop takes effect after being clear (a raised limit reached again, or repricing crossing it again, is a new episode). Episodes are persisted. The item waits on the owner (`INBOX_ANSWER_KINDS`, so bulk dismiss keeps it), carries what it is about (`InboxItem.budget`: budget, period, session, episode, spent, limit, what is held), and its held-work summary is updated in place.
- Its answers (`POST /api/inbox/:id/budget`), each checked against the current episode, scope, session, revision and spend, a stale answer refused:
  - **Raise the limit** to a figure above what is spent now;
  - **Allow the rest of this period**;
  - **Keep it stopped**: resolved with that decision, no allowance, and no new prompt in that episode. Dismissing it one at a time is the same.
- It settles itself when the stop clears another way. A settings write that succeeded before its Inbox event was appended is reconciled at start.
- For a budget with Stop, the exceeded alert isn't raised as well; the warning share still is, and alert-only budgets alert as today.

*Stage by stage*

- **F10b2, the factory:**
  - Model work of an item, stage or scout round waits while its scope is stopped, as a held intent linked to its stage or round before dispatch, so a runner event finds its owner at once.
  - `startTurn`, the `message` wrapper and scout rounds return a held outcome their callers handle: no attempt spent, no deadline or wait started until the work is handed to the runner, no round advanced, and ticks don't queue it twice.
  - On release, builder, reviewer, integrator, revert and scout work goes through the factory's admission (slots, drain, kill switch, caps, the PR still valid); review, integration and revert sessions are attached to their stage when they launch.
  - Work without a model (CI, merge checks) goes on.
  - The factory's own daily limit stays as it is. It stops only new factory work, after in-flight work and reverts, so it can't stand in for a Usage stop, which the gate enforces.
- **F10b3, the PM, the orchestrator and automations:**
  - A role wake whose session would be held leaves its notices pending, doesn't spend its busy retries or report "sent", and one wake is set again for release; the orchestrator's loop-guard relay works the same way.
  - A role message (`sendToRole`) whose role session can't be made because its start is held is stored as a held intent and delivered once the session exists.
  - An ask to a PM (status probes included) answers at once that the PM is held by a budget; the ask and its reply stay linked across a restart, and its reply timeout starts when it is delivered. A late reply that becomes a message to the orchestrator follows the message rules.
  - A role switch, fallback or fresh start checks the gate before the old session is retired. A held replacement keeps the old role session in place, with the replay input and the pending switch stored, and retirement and the queue's move are recoverable if the last check holds. The replayed input is judged on the original run's budget too, so a new session id can't escape it.
  - An automation run: one held intent per triggering occurrence, with a stable key, linked before the scheduler moves on. The run is `held` and counts towards concurrency, dedupe and daily counts as a run. It becomes `running` when its work is accepted, and is cancelled if the automation was removed or turned off by the time it is released; in an archived project it waits until the project is unarchived, as all held work does. A held **Join** (a message to the session joined) keeps the run linked to that message, and the run completes when the message is accepted, not when it is queued. The role-message branch carries the held outcome to the run instead of finishing it. Run statuses and the runs table learn `held`. A trusted triage's auto-start is a held start linked to its item.
- **F10b4, recovery, retries, checks, answers, and turning it on:**
  - Restart recovery's continuation is a held message keyed by the interrupted turn, after orphan cleanup leaves the session in a state the queue can deliver from, instead of failing the session.
  - Reconnect release runs after the reconnect's own reconciliation.
  - Timed auto-retry and the Inbox's Retry are kept per turn or item and deduplicated across the timer, a reconnect and the owner. Only a retry that is handed over counts as an attempt, and the `run_failed` item stays open and linked until it runs.
  - The checks loop's commands run. A message from the owner already held supersedes the repair, and that is recorded; otherwise the repair and its round are stored as a held message before the loop returns, and the run isn't marked `continuing` until it is handed over.
  - A late `ask_user` answer that becomes a new message is stored in the outbox in the same step that settles the question, from the API, the Inbox and unattended answers alike. Native answers and approvals continue a waiting turn and are never held.
  - Then the switch is turned on, with a reconciliation at start of existing spend, alerts, Inbox items and queues; the F8b known limit "Budgets (F10) aren't checked yet" goes.

*Surfaces and tests*

- **API and tools:** `heldBy` (the budget and why) on `StartSessionResponse`, `SendMessageResponse`, steering, the queue's Send now, fork, handoff and review responses, and the role-message tools, so the PM's and orchestrator's tools see it in their text. `BudgetStatus` gains `stopping`, what is held, and for a run budget the sessions it stops.
- **Web:** the budget editor gains role, connection, "each session on its own" and Stop (with the switch's note until F10b4); the list shows "Stopped" and what is held; a session shows "Held by budget …" above its held messages, compaction or start; the Inbox card offers the three answers.
- **Tests:**
  - Each dispatch point holds, including a late hold after its awaits, and undoes its side effects.
  - Held messages, compactions and starts survive a restart and run in order on each trigger.
  - Overlapping budgets; a run budget's allowance stays with its session; a stale settings save is refused; the midnight rollover with no usage; a timezone change.
  - Routing passes a stopped connection over, and holds a routable start when every choice is stopped.
  - A stop episode asks once; a stale answer is refused.
  - Budgets saved before F10b only alert, and nothing changes while the switch is off.
  - A running turn finishes and takes live answers while its next message and a checks repair wait.
  - For F10b2–4, each caller above neither loses work nor spends attempts while held.

**Built (F10b4: enforcement and queued continuations).** Startup reconciles existing spend and stop items, schedules alert evaluation, and checks whether queued dispatch can resume. Restart continuations, timed and Inbox retries, and failed-check repairs each retain their own durable operation. An answer that arrives after `ask_user` returns and the queue message carrying it are stored in one transaction. Native in-turn responses still go directly to the runner.

**Built (F10b1b: held work, dispatch gate, operation ids, routing, release, and UI).** Stop enforcement is enabled by default as of F10b4.

- **Operation ids, runner receipts and claims:**
  - `RunnerWelcome` and `runner.status` carry a runner process `instanceId`; `session.start`, `session.send`, `session.steer`, `session.compact` and `provider.fork` carry an `operationId` stored in the runner's bounded `OperationReceipts` right before provider dispatch (not retried locally on `turn_running` / `steer_thread_lost`), queried via `operation.status`.
  - When a command loses its reply or a runner reconnects (`RecoveryService.recover`), `reconcileOperation` settles known runner receipts (`running`, `succeeded`, `failed`), clears receipts from an unchanged runner instance, judges restarted runners from the replayed journal, or keeps the work marked `uncertain` ("Couldn't tell whether it ran") so it is never re-sent automatically. A start that carried no message (an orchestrator, a PM or a session only being opened) has nothing to send twice: its session goes idle and its next message opens it. An uncertain start waits for a person: "Why is this waiting?" says so, and their message carries it on. A session still preparing its workspace when Agent Rishi stopped fails with that reason.
  - Shared `DispatchClaims` and persisted `OperationOrder` (`queued_messages.order_key` via Drizzle migration `20261130092540_queue_holds`) serialize per-session and per-operation dispatch and preserve FIFO order across starts, messages and compactions.
- **Dispatch boundary and held work:**
  - `BudgetGate` is checked synchronously after all awaits right before runner dispatch across `SessionLauncher.open`, `SessionService` (`start`, `fork`, `handoff`, `review`, `send`, `steer`, `compact`, `flushOutbox`, `continueAfterRestart`, `startQueued`), `startCompaction`, `planFork`, and F6c tool-call checks (`ConnectionService.ensureToolCheck` / `runToolCheck`, returning silently without failing when held). Late holds undo optimistic session status, checks round and pending token side effects.
  - Held messages (`Send now` keeps its original row), held compactions (`queued_messages.kind = "compact"`, `CompactSessionResponse` `{ status: "held", heldBy }`), and held starts (`StartSessionResponse` `{ status: "queued", heldBy }`, deferred `fork` skeleton, post-fork/handoff/review queued start) keep `heldBy` without blocking unrelated conflict checks (`SessionRepo.conflictWork`).
- **Routing and release:**
  - `RoutingService` skips usable non-utility choices with `"budget"` (`RouteSkipReason`) and checks project defaults as well; when every usable choice is stopped by a budget (`RouteBudgetHeldError`), starts wait queued with `routable` metadata and re-route on release (non-connection budget stops still hold with an empty list).
  - `BudgetRelease.sweep` releases eligible starts and outbox heads in persisted `orderKey` order on budget raises/allowances/edits, lower spend, local-midnight rollover, server startup, runner reconnect (after reconciliation), project unarchive, busy-session settle and withdrawn heads, and synchronizes held-work counts onto `BudgetStatus.held` (`BudgetRunStatus.held` for run budgets) and `InboxItem.budget.held` via `message.updated` and `inbox.updated`.
  - While the runner is connected, the sweep also runs every minute (`WaitingModels`), with the sessions that wait for a model: a usage limit resets, and a CLI is signed in, without an event. A step that fails is logged and tried again by a later sweep; the others still run. A held triage start whose author GitHub can't confirm right now keeps waiting; one whose author lost access is stopped.
- **Web UI:**
  - Usage budgets show `"Stopped"` and `"Holding …"` counts (including per-run stopped sessions), `budget_stop` inbox entries show held counts, queued rows show `"Held by budget …"` / `"Compaction held by budget …"` / `"Couldn't tell whether it ran"`, and starts/forks/handoffs/reviews/Now cards surface budget holds cleanly.

**Built (F10b1a: budgets, the gate, and the Inbox's question).** F10b4 enables these stops by default.

- **With the switch off** nothing stops work and nothing new is asked:
  - the gate returns nothing without reading the settings, and they aren't read at start;
  - no stop episode starts or ends by itself, and no `budget_stop` item is made or closed;
  - open `budget_stop` items left from a time budgets were enforced aren't listed or counted anywhere (Inbox lists and counts, bulk dismiss by filter or by ids, the desktop tray); closed ones stay in the Inbox's history. Dismissing one, allowing a period or answering a stop is refused (`409 budgets_not_enforced`);
  - alerts are raised as before.

  What changes on purpose: the editor's new fields and Stop switch; `PUT /api/usage/settings` needing its revision and every owner field (an older client's save is refused, never filled with defaults); budget changes needing their revision. A budget's stop state follows the owner's edits whether or not enforced: editing a budget's scope or period, removing it, or a new timezone ends its episodes and drops its allowances; a new limit ends its episodes and keeps its allowance (the rest of the period was allowed, whatever the limit). Their items are settled once enforced.
- **Contracts** (`packages/contracts/src/usage.ts`):
  - `UsageBudget` gains `role`, `connection` (`BudgetConnection`), `perRun` and `stop` (read as `false` when absent).
  - Budget changes: `BudgetCreate` (Stop on), and `BudgetPatch` with no defaults, so a field left out stays as it is.
  - Revision-bound requests: `BudgetPatchRequest`, `BudgetRemoveQuery` (a whole number, never a blank read as 0), `BudgetLimitRequest`, `BudgetAllowRequest`. `BudgetsResponse.revision` is the revision the budget statuses were read at.
  - Settings: `UsageSettings.revision`, `allowances` (`BudgetAllowance`) and `episodes` (`BudgetStopEpisode`, with the `answer` that ended it and whether it was a dismissal); `UsageSettingsUpdate` (every owner field required, the timezone checked with `isTimeZone`).
  - The gate and the Inbox's answer: `BudgetStatus.stopping`, `allowed` and `runs`, `BudgetTarget`, `BudgetHold`, `BudgetStopAnswer`.
  - The Inbox gains the `budget_stop` kind (an answer kind, so bulk dismiss keeps it) and `InboxItem.budget`, stored in `inbox_items.budget`.
- **Settings writes:** one at a time, each adding one to the revision. An owner change (`commit`) is made on the file read again (`UsageService.reload`). The server's own stop state (`commitState`) is written only if the file is still what its pass read (checked without changing the file); edited meanwhile, nothing is written and the pass runs again on the next tick from the edit. A refused step-1 write (episodes starting or ending) stops the pass before it changes any Inbox item; a refused step-3 cleanup comes after the Inbox changes of step 2, which the next pass leaves as they are. A change that changes nothing (an empty patch, a `PUT` of what is stored) writes nothing.
  - An owner change made on an older revision is refused (`409 settings_changed`).
  - A hand edit is seen at the next write, stop check, alert check or (enforced) gate check. It counts as a new revision even if it left the number as it was (so a change made on what was read before it is refused), and it ends stop episodes and allowances as the owner's edit would. It is written back at once with that revision, so the revision a client is given is the file's, and a later hand edit is compared with this one; alerts and a stop pass follow, even when the request that saw it is refused.
  - A broken file read while usage events are delivered is reported after them, so every listener sees events in order.
  - `PUT` ignores what a client sends of allowances and episodes.
  - Budgets are changed, removed, raised and allowed one at a time (`/api/usage/budgets`), each on its revision. *Unlike the plan*, adding a budget takes no revision: it changes nothing that was read, so there is nothing for it to overwrite.
  - Once a change is written it stands: a failure reconciling stops after it is logged, not returned (so a retried add doesn't add the budget twice), and the next check repairs it.
  - A timezone the machine doesn't know, in a hand-edited file, counts days in the machine's timezone and is logged once, instead of failing.
- **The evaluator and the gate** (`services/usage/budgets.ts`): the same spend and one test of the limit (`atLimit`: spent at or past it) for statuses, alerts, episodes, the gate and answers. The rounded percentage shown has no part in stopping; the warning level compares the unrounded share.
  - `budgetMatches`: null is any; a project budget never counts projectless work; `unknown` counts only for any connection.
  - `evaluateBudget`, `budgetHolds` / `UsageService.budgetGate`, `budgetSpend` (unrounded) and `budgetStopsNow`.
  - Spend counts local days from the period's first day to today, as reports do. A turn dated after today isn't counted until its day comes.
- **Spend** comes from the month's priced turns kept in memory (`BudgetSpendIndex`). The whole month is loaded once per month, timezone and prices, and updated one turn at a time from each committed usage report, so a check never prices a month again.
  - While the service isn't started (or was stopped), nothing keeps it current, so each read loads the month again.
  - *Unlike the plan*, there are no running sums per budget and no ledger generation: each check adds up the month's matching turns in memory, and the set is kept current by each committed usage event instead. That is one pass over at most a month of turns per budget that matches. It costs no query or repricing, and sums can be added later without changing anything else.
- **Stop episodes** (in `usage-settings.json`, the server's), each pass from the file read again. A stop starting or ending is observed at each committed usage batch, so a stop that clears and starts again between two ticks is two episodes. Its Inbox item follows on the next tick. A full pass also runs on every settings write (a dismissal and an answer included), at each alert check, at start and each new day. Each pass works in order, so a crash between steps is repaired by the next pass:
  1. A stop that took effect starts an episode, and one that cleared ends its episode, in one write.
  2. Each episode's item is made to match it. Open `budget_stop` items are read in one query, and the items of open episodes in a batched lookup, so settled history isn't read again:
     - an open episode without its item gets it;
     - a kept or ended one's open item is closed with the answer written with the episode, as resolved or (a dismissal) dismissed; kept without one: dismissed; ended without one: settled;
     - an open episode whose item was closed anyway is kept;
     - an open item no episode refers to (its episode was lost, as with a reset file) is settled.
  3. Ended episodes of past months whose items are closed are forgotten, and allowances of past periods are dropped.
- **The answers** (`POST /api/inbox/:id/budget`) and dismissing an item first apply any answer already written for that stop (it wins, even when the pass that should have applied it failed, and the new one is refused as already answered), then are checked against the same live stop (`liveStop`), in the write that applies them. The item must be its episode's, and the episode open in the current period. The limit must be the one the item shows (a new limit ends the episode and asks again; this is the card's version, in place of the plan's revision). The budget must still stop that work.
  - A raised limit must be above what is spent, unrounded.
  - Raise and allow end the episode at once, so a limit reached again asks again; keep ends the question for that episode. The answer is written with the episode, and its item closed with it.
  - Dismissing the item keeps a live stop, written with the episode as a dismissal so its item is closed as dismissed even after a crash or a later clear (a kept episode from before, with no answer written, keeps its dismissal when it ends); a stop that is over is only closed; resolving it without an answer is refused.
  - Once enforced, a budget with Stop raises its warning (also when spend jumps straight past the limit) but no exceeded alert.
- **A new day** is looked for every minute (only while budgets are enforced), so periods turn over without usage.
- **Web:**
  - The budget editor has role, connection, "each session on its own" and Stop: on for a new budget, with a switch per budget in the list. A row's change is sent on the revision its budgets were read at, in one snapshot with them. The form for a new budget stays until the budget is saved, so a refused save can be sent again. Until enforced it says Stop takes effect later, in the panel and in its toasts.
  - The budget list is read again every minute.
  - The prices dialog lets a draft begin only once the prices are read, and saves it on the revision it was begun on. Refused as changed (`settings_changed`), it keeps the draft and says so, and **Save again**, once the prices are read again (a fetch of them for that conflict that succeeds, not a cache write from another change; after a failed one it offers **Read prices again**), applies it to the prices as they are now; editing the draft meanwhile doesn't pin the old revision again. Removing an override never moves the draft's revision. While a save is on its way the draft and the row actions are disabled.
  - The Inbox shows "Budgets that stopped work" with Raise the limit (above what is spent), Allow this period and Keep it stopped.
  - The sample data client checks settings and budget changes (PUT, POST, PATCH and DELETE) with the same request schemas, unique ids and revision as the server, and like it keeps the revision for a change that changes nothing.
- **Known limits:**
  - Nothing is held yet (F10b1b), so the budget list and the Inbox item don't say what is held, and no session shows "Held by budget".
  - An existing budget's limit, period, scope or alert share can't be edited in the editor (remove it and add it again, or `PATCH /api/usage/budgets/:id`). Only its Stop switch can, so the editor has no draft of an existing budget to keep on a conflict: a refused row change is made again on the list as read again.
  - A `budget_stop` item shows the spend it stopped at and says its limit is reached (not that work waits, until F10b1b holds it); it isn't updated as spend goes on.
  - The revision is a safe integer. One set at the largest by hand can't go higher: writes are refused (`409 revision_exhausted`) until it is set lower in the file and the server restarted. Close or reload every open Agent Rishi window first: a window that read a revision from before could otherwise save over newer settings once the number comes round again.
  - The revision guards one server's writes and hand edits between them, not two servers on one data folder, and there is no lock with outside editors: an outside write landing between the server reading the file and replacing it (one synchronous step) can still be lost.
  - A hand edit made while the server is down is taken as it is at start; its episodes are ended by the start pass only if their stop no longer stands.

**Built (F10a: the figures budgets rely on).**

- **Prices** (`services/usage/prices.ts`):
  - Codex: GPT-6.2 Sol and Astra, at their rates for prompts up to 272k tokens.
  - Gemini CLI and Antigravity CLI: the Gemini 4 and Gemini 3.8/3.6 Flash models at Google's standard rates. Gemini 4 Carbon and Argon are at the rates from 2026-12-01.
  - Antigravity CLI's Claude models (`claude-opus-4-6-thinking`) are priced from Claude's table.
- **Aliases:** a Claude Code alias is reported and priced as the model it stands for (`canonicalModel`): `opus` is `claude-opus-5-5`, keeping a context suffix. Reports apply it to every row, old ones included, so one model is one row (a context suffix keeps its own: `opus[1m]` joins `claude-opus-5-5[1m]`, not `claude-opus-5-5`); a report or CSV narrowed to `opus` finds them, and the factory scorecard groups the same way. The alias rows left the bundled table; a price the owner saved for an alias itself still wins.
- **Daily average:** spend divided by the days in range with any use (`averages.perActiveDayUsd`, `activeDays`), not by every day in the range. A day with tokens counts even if they cost nothing; a day with neither doesn't.
- **What a turn costs** is the same whatever the connection: the provider's own figure when it reports one, else an estimate from the price table, else nothing (`unpriced`). So "priced as" below is about the estimate; a reported figure always wins.
- **Spend by connection:**
  - The ledger records the connection each turn's session ran on (`usage_ledger.connection_id`). The migration fills it in for turns recorded before, from their session; a turn whose session is gone is marked unknown (`""`), never counted as a sign-in.
  - The `connection` dimension keys a row `connection:<id>` or `sign-in:<cli>`, labelled by the connection's name ("Removed connection" once it is gone) or "Claude sign-in"; an unknown one is `unknown`. Reports can be narrowed to one (`UsageQuery.connection`), and the CSV has a `connection_id` column.
- Spend by role was already there; by team comes with F11, which needs a team run recorded on the ledger rows of every session it runs.
- **Known limits:**
  - A price change that a provider announced ahead is in the table with its day (`LATER` in `prices.ts`), and a turn is priced at the rate of its own day: Gemini 3.8 and 3.6 Flash rise on 2027-01-01. Other changes have no dates (`asOf` only says when a row was checked), so Gemini 4 Carbon and Argon turns before 2026-12-01 are estimated at the higher new rates.
  - Longer prompts' rates aren't modelled: GPT-6.2 past 272k tokens and Haiku 5.5 past 100k are estimated at the shorter rate, so such turns are estimated low. Charges other than tokens (Google's cache storage, grounding) aren't estimated.
  - An alias is priced as the model it stands for today, so a turn from when `opus` meant an older model is estimated at today's rates.
  - An id that only starts with an alias (`opus-thinking`) isn't one: it counts as unpriced, and shows as such, until a price is added for it.
  - A model id that extends a priced one at a `-` (`gpt-6.2-sol-mini`) is priced as that one, as dated snapshots are. A variant with a price of its own needs its own row.
  - A subagent's card prices each entry as the provider reported it, so an entry without a model (the session's `opus`) and one naming `claude-opus-5-5` show as two lines with the same name.
  - The migration reads only the session row, not its events. Sessions are archived, never deleted, so a ledger turn without its session (`unknown`) means the row was lost some other way. Sign-in and unknown both export as an empty `connection_id`.
  - Utility jobs (titles, summaries and the like) record no usage, so they are in no report.

## 9. Role templates and teams

### 9.1 Role templates

A role template defines one virtual teammate:

- name and purpose (instructions);
- model: a capability plus a preference (cheaper, stronger, or a different provider from another role);
- rights: read the repository, write code, use the web and browser, create GitHub issues, and so on;
- Vault grants;
- budget;
- the shape of its report (named fields the next role reads).

Today's fixed roles (orchestrator, project manager, agent, and the factory's roles) become **built-in templates** on the same engine, so they keep their behaviour and tools while new roles are added alongside them. MCP tokens stay role-scoped; the role now names a template.

The role catalog is available at `GET /api/role-templates`. Add `?projectId=<id>` to read a
project's files alongside the data-folder templates and built-in roles. Role files live in
`teams/` in the data folder or `.agent-rishi/teams/` in the repository. A declaration uses
`kind: role_template`, `version: 1`, a stable `id`, `name`, `instructions` and a
`model.capability`. It may also declare `model.preference`, `rights`, Vault item IDs in
`vaultGrants`, a `budget.limitUsd` and named `report` fields. The catalog reports conflicting
IDs and applies ownership from the install. Team sessions carry the template identity on their session and MCP token. Built-in roles keep their existing scopes.

When a YAML run declares write, browser, web or Vault rights, the Inbox shows one permission card covering the snapshotted roles before the first step dispatches. Read-only runs can start immediately. The card lists the rights and Vault item IDs so the owner can approve or cancel the run.

- `write-code` prepares a local Git worktree. The role can read, create and replace UTF-8 code files through two session-scoped MCP tools. Replacement requires the current file hash. The native provider stays read-only. The owner can inspect the worktree changes in the role's session.
- `use-web` enables browser navigation, snapshots and waits. `use-browser` also enables clicks, typing, keyboard and other ordinary browser controls. The tools act on the role's own session browser.
- `vaultGrants` can name API credentials used by the role's model connection. In Settings › Vault, grant the item to the YAML role ID, project and model connection. The server checks for that exact grant when routing and opening the model session. If the grant is missing or expired, the step waits and appears in the Inbox. Keys are applied by the existing connection adapter.
- Your own connectors, plugins and MCP servers are never a role's: it has its CLI's own tools and those its rights give it (`docs/security.md`, Your connectors in unwatched sessions).
- `model.exact` ties a role to one source and model, with no fallback (below).
- GitHub issue creation uses the built-in Planning Team's approved Task Manager flow. Vault environment secrets use their own destination integrations.

**One exact model.** A role that must be a certain model names it:

```yaml
model:
  capability: reasoning
  exact:
    source: connection:Sarvam AI   # or sign-in:claude
    model: sarvam-105b
    proof: answer                  # optional
```

- The role runs there or waits, and says why. A connection goes by its name, which no other connection may have. The model profile still has the last word.
- When your list of models for agents isn't empty and doesn't hold the model, the run asks for your approval before the role starts.
- Every report says which model answered and how that is known: `answer` (Agent Rishi read the name in the API's own answers: API-key connections on OpenCode), `cli` (the agent CLI says so: Claude Code, Codex) or `asked` (only what was asked for: the others). `proof` is the least that will do, and a team file that asks for more than its source can give is refused.
- A report from another model isn't used. The run stops with both names. An alias such as `opus` counts as the model it stands for, and `answersAs` lists other names the model answers under.
- A role of a `parallel_validate` step can't name one model.
- `context` gives the model's context window in tokens, where nothing else says it.

### 9.2 Teams

A team is a set of roles and a flow:

- **steps** in order;
- **loops** between two roles until one approves, with a maximum count;
- **gates** where the owner approves before the flow continues (for example a plan and its budget);
- limits (cost per run).

Each project can run teams. Its project manager leads them. Every step's report is a structured item in the project's history and in the Inbox.

Templates and teams are files (`.agent-rishi/teams/<name>.yaml` in a repository, or `teams/` in the data folder). Start a file-defined team from the project's Planning tab or ask the PM to start it. Active runs snapshot the YAML and carry their report history through restarts.

```yaml
kind: team
version: 1
id: design-review
name: Design review
budget:
  limitUsd: 5
steps:
  - kind: role
    id: research
    role: research-brief
  - kind: review_loop
    id: review
    planner: design-planner
    reviewer: design-reviewer
    inputs: [research]
    maxRounds: 3
    approveField: approved
  - kind: owner_approval
    id: sign-off
    title: Approve the design review
```

Each named role needs a `role_template` YAML declaration. The reviewer declares the named approval field as a required boolean. Later steps select the reports they read through `inputs`: a step ID for the whole report, or `{ step: research, fields: [findings, risks] }` for the parts a role needs. A review loop uses a different eligible provider and stays queued after its maximum number of dispatched reviews. The Planning tab records all reports and the Inbox carries decisions and grouped model waits.

A `parallel_validate` step has several model families judge the same thing at once, each in its own session without the others' answers, and joins their reports into one that names every disagreement:

```yaml
  - kind: parallel_validate
    id: validate
    role: idea-validator
    families: [gpt, claude, glm]
    inputs: [research]
```

A family is a part of the model's ID, so `sonnet` and `haiku` work too. All sessions of the step run on one sign-in or connection: the first one that offers a model of every family, among those the model profile allows. When none does, the run waits for a model. The role's report should declare `stance`, `confidence`, `evidence`, `assumptions` and `summary`, which the joined report reads.

A role whose answer isn't the report it declares is asked again up to twice, in a new session that is told what was wrong and is given its earlier answer to correct. A validator is asked again by itself while the others work on, and a review nobody gave spends no round. After that the run is queued with the reason, and **Resume** in the Planning tab starts the step afresh. A role that may write code or use the browser's clicks isn't asked again by itself, because it may already have changed something. Neither is one whose session was stopped.

**Input that fits.** Before a role starts, its prompt is measured against its model's context window, less what the agent CLI needs for itself. One that is too big stops the run before anything is sent, with the size of each input: give the role less with `fields`, or a model that takes more. A text field of a report can have `maxChars`, and a longer answer is asked again. When a CLI compacts the conversation while a role works, the report says so, and a report whose own input was lost that way isn't used. Where the window isn't known, the report says that the size wasn't checked. Gemini CLI, Antigravity CLI and Cursor don't say when they compact.

**Evidence that was opened.** A report field of the type `evidence` is a list of claims, each with where it comes from: a place in the project (`src/a.ts:10-20`) or a web address.

```yaml
report:
  - name: findings
    type: evidence
    minOpened: 5
    web: { min: 2, hosts: [github.com, arxiv.org] }   # at least one of each host
```

- Agent Rishi compares every citation with what the role's session really opened and marks it `opened`, `not opened` or `not found`. The next roles and your approval card show the marks.
- A citation may name several places (`src/a.ts:10-20,31; src/b.ts:7`): all of them have to be opened.
- A role that opened too little, or cites a place that doesn't exist, is asked again and told which. After two more tries the run waits for you.
- For web pages, give the role `use-web`: Codex and Antigravity CLI need Agent Rishi's browser for it.
- `opened` says that the role looked, not that the source proves the claim. That is for a critic or reviewer role.

**The same code and background.** A team file can say what every role shares:

```yaml
code: commit
context: [docs/foundation.md, docs/security.md]
```

- `code: commit`: every role works in a checkout of the commit the run starts on, also when the project moves on meanwhile. The checkout is removed after the role's step. When you write to that role later, it comes back at the same commit, and from then on it is kept and cleaned up like any session's worktree. Uncommitted changes aren't in it, and the run says how many there were. Without the field a team reads the project folder as it is.
- It needs a project with Git, and roles that only read: a role with `write-code` would lose its work with the checkout, so such a team is refused. Where the project's agents work in a clone (a container, WSL or another computer), the commit has to be pushed.
- `context`: up to 20 text files of the project, 200 KB together, given to every step. They are read once, when the run starts (from the commit with `code: commit`, else from the folder), and the run keeps their SHA-256. They count into the input's size.
- Refused: a path outside the project, a link out of it, a file of secrets, and a text that holds a value from your Vault.
- The run in the Planning tab and the approval card name the commit and the files.

Usage records the team, run and template role for each new team session. Daily and monthly Usage budgets can target a team ID or a team run ID. A YAML team budget caps the run's accounted spend across its steps. A role budget caps that role's accounted spend within the run. These declaration limits hold later model dispatches, and the owner can raise them from a held run.

### 9.3 The built-in planning team

The PM leads the Planning Team. It moves through Researcher → Planner ⇄ Reviewer → Budget Estimator → owner approval → Task Manager. The approved plan becomes GitHub issues for the project's PM and agents in a GitHub project. In a plain workspace, approval saves a local Markdown plan.

The built-in flow and review policy are available at `GET /api/teams/planning`. Start a run from the project's Planning tab or ask its PM. The Planning tab shows queued runs and report history. The Inbox carries the owner's approval card. The four report-producing steps use configured agent model routes in read-only sessions. The server runs Task Manager's GitHub writes after approval.

#### Review cycles and queued work

- A review cycle has at most three dispatched reviews. After three reviews without approval, keep the run queued with its latest plan, unresolved findings and review history. Each blocking finding has a stable ID. Only dispatch a new review for a revision that addresses an open finding with a meaningful change to the plan or new evidence. When a finding needs evidence, the PM can send that question back to Researcher.
- By default one additional automatic review cycle is available. After two cycles, the run stays queued until new evidence, an authorized change of scope or an explicit resume can move it forward. Provider availability alone doesn't reset the review counter. Show routine revisions and waits in the digest. Notify the owner once when their decision can clear a blocker.
- On every dispatch, including after a wait or fallback, Reviewer uses an eligible provider different from the provider that produced the plan version. If the required role has no eligible model, pause that stage in the queue and report the role, reason and resume condition in the Inbox. Group runs affected by the same outage in one notice and update it in place. Resume from the saved stage when an eligible model is stable again. Waiting for a model spends no review attempt. Other runs continue.

Nobody can be asked while the team works. The roles settle a choice nobody has made with a sensible default and list it as an assumption under the plan's risks. The owner sees it on the approval card and can send the plan back.

#### Steps that fail

- A session that gives no usable report (the wrong shape, a question nobody answers, a dropped connection) is followed by another for the same step, at most twice in a row, which is told what was wrong. Then the run waits, queued. A review that gave no verdict spends none of the plan's reviews.
- A provider that is signed out, too old or refuses the model is passed over by this run for an hour, and the step goes on with another. Without a routing list and a verified connection, the provider set for agent sessions comes first. When none is left the step waits for a model.
- Research findings cite entries of `sources` (web pages) or places in the repository (`src/a.ts:10`).
- A queued run that only the owner can move on gets one Inbox notice with the reason, which closes when the run goes on.
- A run that a project manager started tells whoever asked: the orchestrator when it passed the request on, else the project manager, when the plan waits for approval, is in place, or the team stops. Neither has to look again.

#### Owner approval

Show a single card per run with a short plan, proposed tasks, estimated range, requested cap and material risks. Comments are optional.

| Action | Where it goes |
|---|---|
| Approve | Record approval of this plan version, estimate version and spending cap. Then admit Task Manager for a GitHub project or save the workspace plan. |
| Revise plan | Return to Planner, with an optional lower budget target. Send specific gaps in evidence back to Researcher. Review and estimate the new plan. |
| Reduce budget | Return to Budget Estimator for alternatives that preserve the approved scope and acceptance criteria. Changes to tasks, dependencies, execution order or scope go through Planner and Reviewer before estimation. |
| Cancel | End the run at the owner's request and retain its history. |

When the active plan or estimate version changes, supersede its previous card and invalidate the previous approval immediately. Task Manager checks the current approval and claims each task before issuing a GitHub write. Progress updates within the approved versions and spending cap don't create another card.

#### Reports and handoffs

The server records the project, run, step, role, report ID, schema version and input report IDs with each report. Reports point to the exact plan or estimate version they use. Their required fields for the Planning Team are:

| Role | Required report fields | Consumer |
|---|---|---|
| Researcher | `problem`, `findings` with evidence references, `constraints`, `openQuestions` with stable IDs and a blocking flag | Planner reads the findings, constraints and questions. |
| Planner | `planVersion`, `goal`, `inScope`, `outOfScope`, `tasks` with stable `taskKey`, title, description, acceptance criteria and dependencies, `risks`, `questionResolutions`, and any addressed review finding IDs | Reviewer reads the plan and checks open blockers. Estimator reads the entire approved plan, including scope, criteria, dependencies and risks. |
| Reviewer | `planVersion`, `verdict`, `summary`, `blockingFindings` with a stable ID, reason, affected task or plan scope and required change | Planner reads the blockers on a request for changes. Estimator receives the plan version when approved. A plan with unresolved blocking research questions can't proceed to owner approval. |
| Budget Estimator | `planVersion`, `estimateVersion`, `costByTaskUsd`, `estimatedRangeUsd`, `requestedCapUsd`, `assumptions`, `modelPlan` | The approval card reads the estimate and material assumptions. Task Manager receives the approved plan and model choices. |
| Task Manager | `approvalId`, `planVersion`, `issues` with `taskKey`, issue number and URL, and `pendingTasks` with a reason for waiting | PM sees created issues and work that remains. |

Every created issue carries a durable marker derived from `runId` and `taskKey`. After a restart or an uncertain GitHub response, reconcile the marker against existing issues, including closed issues, before trying to create anything. Keep uncertain tasks queued until their earlier outcome can be checked. Reuse matching issues and record their URLs so a partial run resumes without duplicates. Apply dependency links when the necessary issues exist.

Queue transitions and progress go to project history and the digest. Model outages and decisions that need the owner update the Inbox without repeating the same request.

## 10. Workspaces without code

Add a folder without Git from Add project to use it as a workspace. Sessions run directly in that folder. The project offers Planning, session history and the Inbox, and its autonomy choices support manual and assisted work. YAML teams can read files and produce reports in the same folder.

A built-in Planning Team run started in a plain workspace keeps its local output through approval and restart. Once the owner approves the exact plan and budget, the server saves `plans/<run-id>.md` in the workspace with the scope, risks, budget, task dependencies and acceptance criteria. The run history shows the file's relative path. If the folder is unavailable or another file occupies that path, the run stays queued. Restore the folder or move the conflicting file, then choose **Retry save** in Planning. The same approval and reports carry forward.

## 11. Integrations

External services (mail, calendars, issue trackers, stores) connect as MCP servers whose credentials come from the Vault through grants. Each integration's tools declare their action kind (§7). Integrations are enabled per role.

### 11.1 GitHub issue lookup

The managed `integration_read_github_issue` tool reads one issue from the project's repository. It declares `read` and uses GitHub's hosted MCP server in read-only mode. The server supplies the repository and upstream operation. The model supplies the issue number. Issue titles and bodies are untrusted content.

1. Create a fine-grained GitHub personal access token for the repository with read access to Issues.
2. In **Settings › Vault**, save it as an environment secret named `AGENT_RISHI_GITHUB_ISSUES_TOKEN`.
3. Open the saved item and grant it to the GitHub project and either its PM or a YAML role template ID. For a YAML role, put the saved item's ID in the template's `vaultGrants` and approve the run's permission card.

The grant is bound to the repository, project and role. An expired or revoked grant removes tool access. A YAML step with a missing integration grant stays queued and gets one Inbox notice. The server applies the credential as an Authorization header to GitHub. Vault activity records its use.

[GitHub MCP server configuration](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md)

### 11.2 GitHub issue comments

A project PM can use `integration_request_github_comment` to stage one issue comment. This managed `outbound-message` action asks the owner in the Inbox with the full comment and target repository and issue. **Allow once** approves that exact request. **Deny** closes it. The card expires after 15 minutes or when its grant expires, whichever comes first.

For comments, save a separate fine-grained token as an environment secret named `AGENT_RISHI_GITHUB_ISSUE_COMMENT_TOKEN` with Issues write access to the intended repository. Grant it to that project's PM. The server checks the granting project, issue, credential and current grant before submitting. Vault values in comment text are refused.

The server records the one-time claim before contacting GitHub. A successful response adds a link to the comment. If GitHub's response is uncertain or the server stops after the claim, the Inbox records the unconfirmed delivery. Repeating the same request returns its existing outcome. Check the issue before sending another comment. This integration supports issue comments; the existing built-in GitHub tools keep their policy.

[GitHub MCP issue tools](https://github.com/github/github-mcp-server#issues)

### F13 live verification

The automated tests use a simulated GitHub MCP server. The live checks passed on a dedicated test repository with repository-scoped Vault credentials.

- [x] Configure the read-only grant, read a known issue through the managed lookup and verify the Vault audit entry.
- [x] Configure the separate write grant, approve the exact issue comment in the Inbox and confirm its GitHub receipt and Vault audit.
- [x] Replay the exact approval after a restart. The server refused it as stale, kept the original GitHub receipt, and the test issue still had a single copy of the comment.

## 12. Media engines

Media engines have a shared interface for detection, selection and generation. The kinds are `image`, `speech` and `video`. The built-in image engines and ElevenLabs text-to-speech use that interface. Image settings keep the explicit engine, automatic preference order, project overrides and daily caps. Cloud speech keeps the streaming endpoint and voice settings.

In Settings › Models, media engines list their own capability and default model. Profile rules can match a source such as `media:image:openai` or `media:speech:elevenlabs`. The built-in profile allows all registered engines. With a custom profile, allow the capability and model you want to use. An engine whose default model is unnamed needs `models: ["*"]` for its source. The browser's local speech playback and the existing dictation engines keep their settings.

### 12.1 Video connections (F14)

An agent uses the same tools for every video provider. The server picks a connection and model, runs the job, and delivers the video to the requesting session. A project's video routing and model profile govern that choice independently of the model running the agent.

#### Agent workflow

1. Call `generate_video` with a `requestKey`, a `prompt`, and optional `aspectRatio` and `durationSeconds`. The initial request is text-to-video. The server returns an Agent Rishi `jobId` and its current state as soon as the request is saved. Retry a lost reply with the same request key and input to get the same job. Changing the input under the same key is a conflict. The key is scoped to the requesting session. Resolve and save the default aspect ratio and duration before routing so each eligible adapter receives the same effective request.
2. Continue other work while the server submits and tracks the job. Use `video_status(jobId)` to read its recorded state. The server schedules provider status checks and resumes them after restart. The calling agent's connection can close while generation continues.
3. A successful job returns an `artifactId` and a workspace-relative MP4 path under `generated-videos/`. The server shares the artifact in the session once and uses the existing wake queue when a PM or orchestrator asks for `wakeWhenDone` in `video_status`. Session-scoped credentials restrict status and delivery to the owning session. The owner can see the selected provider, model and any delay in the job's status.

#### Connecting and choosing a provider

- **Settings › Video generation** lists the owner's connected video providers and their readiness. The owner can disable video generation, pin one connection and its registered model, or use **Auto** with an ordered list. A project can override the defaults. A new installation starts with video disabled until the owner enables it.
- Extend the media engine registry with video adapters. Each adapter supplies its engine and model IDs, supported aspect ratios and durations, readiness, submit, reconciliation and result retrieval. A provider's operation ID and download format stay inside the adapter. Cancellation and recovery by request key are declared capabilities. Settings and job status use those capabilities to offer the actions the adapter supports.
- The built-in **Gemini Omni 1.2 Flash** adapter reuses the server's Gemini API key. It requests 720p video through the Interactions API and recovers submitted work through the stored interaction or Files API reference. It checks whether a key is configured without spending credits. A job that ends without a usable video is recorded with the tokens Gemini reports, or with the estimate when a video was made; one Gemini failed or cancelled without reporting any counts as free. Model access, billing and the live output are verified separately.
- Additional adapters register with the same workflow. Higgsfield MCP is a candidate for existing account credits once its sign-in, recoverable task reference and MP4 retrieval are verified. The separate Higgsfield REST API is another adapter option for accounts with an API balance.

[Gemini Omni video API](https://aistudio.google.com/docs/omni) · [Higgsfield MCP account access](https://higgsfield.ai/creator-hub/help-center/integrations/what-is-higgsfield-mcp) · [Higgsfield REST task API](https://open.higgsfield.ai/quick-start)

#### Dispatch, recovery and delivery

| State | Server behavior |
| --- | --- |
| `queued` or `held` | Save the intent before dispatch. In Auto, try the first connection whose capabilities cover the request and whose model profile, permissions and budget allow it. Apply project, role and run stops before choosing. Auto may skip a connection that is stopped or unavailable before submission. A pinned connection stays selected. If no eligible connection can dispatch, keep the job queued with a reason and recheck on a relevant change. |
| `submitting` | Claim the job and persist the chosen connection, model and attempt before calling the provider. Recheck authorization and Usage Stop at that boundary. Attach the provider operation ID as soon as it is known. |
| `awaiting_confirmation` | When submission may have reached the provider and the reply is missing, reconcile with that same connection. Replay submission only when its adapter guarantees idempotency for the original request key. Otherwise keep the attempt pending and report once if it needs the owner. Switching providers is safe only when the earlier submission is known to have been refused before acceptance. |
| `running` or `delivering` | Poll the pinned connection with backoff. A budget stop holds new submissions while status checks and delivery of accepted jobs continue. When a result is ready, fetch it server-side from the adapter's allowed output locations, validate it as a bounded MP4, and save the artifact and workspace file under the job ID. Repeat delivery safely after a crash or unavailable workspace. A change of routing never changes the job's owning provider account. If access is lost, keep the job and ask for that account to be reconnected once. |
| `completed`, `failed` or `cancelled` | Return the saved result, provider failure or confirmed cancellation on subsequent status checks. Removing a queued job cancels it locally. For accepted work, report cancellation only after provider confirmation and preserve any charge already incurred. Retrying a terminal failure is a new intentional request. |

The server stores the job owner, request key, input, state, selected connection and model, provider operation reference, next check time, and delivery and usage receipts. It scopes credentials to the selected connection and excludes secret values and provider download URLs from tool output and transcripts. Record actual spend when the provider reports it and a labeled estimate when it does not. Use the existing Usage gate and release triggers (§8) to admit new work and the same Inbox episode to report a budget stop. Other blockers appear in job status and ask the owner once when action is required.

#### Verification

- Run the same tool contract against two fake adapters, with the preferred connection unavailable, pinned, disallowed by the profile, and stopped by budget. Check that routing preserves the requested options and a project-wide stop holds both choices.
- Replay a lost tool response and restart at submission, accepted-job polling and artifact delivery. Verify one paid generation per request key, one saved artifact and one session notice. A different session cannot read or resume the job. A lost connection and a changed Auto order leave accepted work pinned to its original account.
- [ ] Verify Gemini live with an existing video-enabled API key. Generate a short clip, restart after the provider reference is saved, inspect the delivered MP4 and check the usage receipt. The automated tests cover the request and response shapes with a stub, plus routing and recovery with two fake adapters. The live attempts returned HTTP 429 before a provider reference was saved. Resume this check when a video-enabled project is available. Video generation defaults to off, so the rest of Agent Rishi can be verified without calling this API.

## 13. Reports, notifications and approval channels

### F15a. Inbox reports and desktop notifications

Every Inbox item maps to a typed report with its kind, state, attention needed and known cost. The Inbox shows whether a decision, review or other attention is needed. A budget stop shows the scope, spend, limit and held work together. Older items still render from the fields they have. The full request and its existing actions stay in the Inbox.

In-app toasts can show the Inbox title and description. System notifications use fixed text for the report kind and numeric budget amounts where available. A click opens the corresponding Inbox item or failed session. Existing category switches and burst grouping control how often the desktop and browser notify the owner.

### F15b. Telegram approval channel

The first external channel uses an owner-paired private Telegram bot. Agent Rishi polls the Bot API over outbound HTTPS, keeping its listener on 127.0.0.1. No webhook is installed.

- In **Settings › Notifications › Telegram approvals**, save a dedicated bot token in the OS keychain. Choose **Pair Telegram**, open the pairing link, and tap **Start** in the bot's private chat within five minutes. The server binds the channel to that Telegram user. Disconnecting or replacing the key invalidates the pairing and its outstanding buttons.
- Budget stops offer **Allow this period** and **Keep stopped**. Planning approvals show the plan and estimate revisions, task count, estimated spend range and requested cap. The button approves that exact revision at the quoted cap. Open the Inbox for the full budget scope or plan, to raise a limit, or to revise a plan. Other approval kinds use their existing Inbox controls.
- Messages use the structured report and the permitted numeric fields. Raw Inbox titles, bodies, repository and project identifiers, code, credentials and transcripts stay in Agent Rishi. Each message has signed buttons valid for ten minutes. The first valid decision consumes all its buttons before dispatch. The current Inbox entry, budget episode, plan revision and cap are rechecked using the existing services.
- Pairing, poll position and used decisions survive a restart when the key remains available. The app sends at most one summary for each open revision. If delivery is uncertain or a button expires, the Inbox still accepts a decision.

- [x] Live verification with a dedicated Telegram bot and private test chat. The owner paired the bot, allowed a synthetic budget stop for the period, and approved the exact test plan and estimate. The approval saved one local Markdown plan. Both decisions survived restart, and both old buttons were refused when pressed again. The automated tests use a fake bot and verify pairing, summary privacy, expiry, stale revisions and replay.

[Telegram Bot API](https://core.telegram.org/bots/api) · [Telegram private-chat pairing links](https://core.telegram.org/bots/features#deep-linking)


## 14. Changes to Locked decisions (DESIGN.md §3)

| Area | Today | Proposed |
|---|---|---|
| Agents | Each provider through its CLI and the user's own login | The same harnesses, plus **connections**: API keys, cloud accounts and OpenAI-compatible endpoints, held in the Vault (§4) |
| Agent ↔ app | Role-scoped tokens for orchestrator, PM and agent | Role-scoped tokens for any role template; the old roles become built-in templates (§9) |
| Utility model | One model setting | A routing list like any role's (§6) |
| Secrets (DESIGN.md §6) | A few keys in the OS keychain; API keys an advanced alternative, never the default ask | The Vault (§3); API keys are a first-class way to connect |
| Platforms | Windows, macOS and Linux; Windows tested first | Linux is first-class (Enterprise is Linux-only and CI runs on Linux); Solo also ships for Windows |
| Repository | About five packages, one npm package | Foundation packages plus `editions/` (§1) |
| First-run setup (DESIGN.md §14) | "API keys are only an advanced alternative, never the default ask" | Subscription and API-key connections are offered side by side |

## 15. Stability work that comes first

- **Data safety.** Regular backups of the database and settings, a tested restore, and an integrity check at startup. An unclean shutdown on the development machine once left zero-filled files in a git checkout; the data folder must survive that.
- **Linux parity.** Linux builds, `pnpm verify` and keyring detection on Linux, and Linux installers, at the same level as Windows today.
- **CI.** Hosted CI is unavailable on the main account. A private mirror repository on another account runs the Linux checks; Windows checks and the Windows installer run on the owner's Windows machine.
- **Flaky tests.** Two web tests fail under load only (`in-place-session-panel.test.tsx`, and a toast timer that outlives its test in `live-effects-toasts.test.tsx`).

## 16. Order

| Step | What | Depends on |
|---|---|---|
| F0 | This design | – |
| F1 | Data safety | – |
| F2 | Linux parity | F3 |
| F3 | CI mirror and flaky tests | – |
| F16a | `editions/` layout, `EditionConfig`, the import rule | F0 |
| F4 | Ownership and scope fields | F0 |
| F5 | Vault core, `api-credential`, grants, redaction, audit | F4 |
| F6 | Connections, one detection with "verified", live model lists, capability probe | F0 |
| F7, F8 | Capabilities and profiles; routing | F6 |
| F9 | Policy action kinds | F0 |
| F10 | Usage and budgets | F6 |
| F11 | Role templates and the team engine | F7–F10 |
| F12 | Workspaces without code | F11 |
| F13, F14, F15 | Integrations; media engines; reports and approval channels | F5, F9, F11 |
| F16 | Edition draft releases, isolated update feeds and desktop links, branded About, starter templates and the Enterprise department profile lock | all |

F1, F3 and F16a can start at once; each step lands as one or more pull requests, each checked with `pnpm verify`.

## 17. Open questions

- Enterprise on Linux: the desktop app (AppImage or deb), or the server with the web UI only, or both?
- macOS: keep building it as today, or stop?
- Which secret manager, if any, a company would plug into the Vault.
