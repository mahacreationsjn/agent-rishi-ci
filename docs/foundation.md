# Agent Rishi Foundation and editions

> Status: **proposed**, 2026-11-27. Not in force until the owner approves it by merging. Once approved, the "Changes to Locked decisions" in §14 are carried into [DESIGN.md](DESIGN.md) section by section as each part is built, and this file records what is still to come.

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
4. **Releases are per edition:** `pnpm release <bump> --edition solo` builds Windows (from a Windows machine) and Linux installers; `--edition enterprise` builds Linux only.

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

The Vault holds the secrets agents use. **Agent Rishi puts a secret where it is needed; the model never sees its value.**

### 3.1 Items

| Kind | Example | Where Agent Rishi applies it | When |
|---|---|---|---|
| `api-credential` | A model provider's API key | The environment of the session process that uses the connection, or a header the server adds | First |
| `env-secret` | A database URL, an MCP server's token | The environment of the chosen project's sessions or MCP server, nothing else | Second |
| `login` (optional TOTP key) | A staging dashboard | Typed into the matching sign-in form by the runner's browser, never by the agent | Later |

Payment cards are not stored.

### 3.2 Storage

- Items are encrypted with AES-256-GCM in Agent Rishi's data folder. Each value's associated data binds it to its item id, owner and purpose, so a copied value doesn't decrypt elsewhere.
- Only the data key lives in the OS keychain (through the existing `SecretStore`).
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
  - `unavailable`: no OS keychain. The in-memory fallback can't hold the key, because it would be lost on restart.

  A value that doesn't open, for example one copied onto another item, marks only that item unreadable.
- **Restoring a backup:** on the same computer, a restored database opens with the keychain's key. On another computer it is `locked`.
- **Grants** bound role, project, destination (`connection:<id>`, `origin:<scheme://host:port>`, `mcp:<name>`) and end time. A bound left empty means any. `VaultService.use` returns a value only when a grant matches, and records both uses and refusals (`vault_grant_needed`).
- **Redaction.** Every event goes through the Vault's redactor before the event log stores it. Streamed chunks are checked at their edges too, so a value split across chunks is hidden. Session exports also hide Vault values. Values must be at least 8 characters, so hiding them doesn't blank ordinary words.
- **API:** `/api/vault` (`status`, `items`, `grants`, `audit`). No route returns a value.
- **Settings › Vault (F5b):**
  - Add an API key or environment variable; rename it, replace its value, or delete it.
  - Grant it by role, project and end time.
  - Import a `.env` file (`POST /api/vault/import-env`). Each `NAME=value` becomes an `env-secret` named after it, all in one transaction. Lines left out, and variables already in the Vault, come back with the reason, never the value.
  - See the Vault's activity.
  - A locked or unavailable Vault says why and offers nothing to add.
- **Still to come:**
  - CSV import from a password manager, with `login` items;
  - applying values to sessions (F6b, for API-key connections);
  - the Inbox request for an ungranted item;
  - redaction in the runner's own journal once values reach the runner;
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

  A check whose address or key changed while it ran is dropped. A passing list makes the connection `verified`, with the time. A refused key leaves it `credential_found`, a removed grant or key leaves it `configured`, and each says why; an error never contains the key. A server without a models endpoint keeps model IDs the owner adds by hand, and is verified by one of them passing the tool-call check (F6c).
- **API:** `/api/connections` (list, create, update, delete, `check`).
- **Settings › Connections:** add a connection with a key from the Vault (or none for a local server), see its level, models and last check, add model IDs by hand, check it again, or remove it.
**Built (F6b, part 2: sessions on a connection).**

- **Starting one:** `StartSessionRequest.connectionId`. The connection must be `verified`, and the model one it lists (its first when none is named). The session runs in the connection's CLI (`connectionHarness`), and `Session.connectionId` records the connection. New session offers "Run on": a CLI's sign-in, or a verified connection and one of its models.
- **The key:** for every start and resume, the launcher reads the key from the Vault under the connection's own grant (`ConnectionService.sessionConnection`). The read is audited with the session. The connection is checked as it is at that moment: a connection that is no longer verified, or no longer lists the session's model, is refused, so a start that waited in the queue can't run on a changed address. The key travels to the runner in `SessionOptions.apiConnection`, which nothing stores, logs or journals.
- **Which runner:** only this computer's runner gets the key; a remote or sandboxed runner is refused. The runner must also say it can open such a session (`RunnerCapabilities.apiConnections`). An older runner would drop the connection and open the CLI on its own sign-in, so it is refused (`connection_runner_outdated`).
- **In each CLI** (`packages/providers/src/connection-launch.ts`, from each CLI's documented settings and source). Every launch pins the connection's own address and switches off inherited settings that would pick another account or endpoint:

  | CLI | How it gets the key | How its shell is kept from the key |
  |---|---|---|
  | Claude Code | `ANTHROPIC_API_KEY` and the connection's `ANTHROPIC_BASE_URL`; a gateway token and every cloud switch (Bedrock and its Mantle endpoint, Vertex AI, Foundry, Claude on AWS or Google Cloud) are emptied | `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` |
  | Codex | A model provider of the thread's own, with `env_key` and `requires_openai_auth = false`, so no sign-in runs and `~/.codex` isn't touched | `shell_environment_policy.exclude`; its stdio MCP servers get only the variables Codex passes by default |
  | Gemini CLI | ACP `authenticate` with method `gemini-api-key` and the key in `_meta`, kept in memory only; another address goes in `_meta.gateway`. A private `GEMINI_CLI_HOME` (`<home>/connection-homes/<session>/gemini`) leaves `~/.gemini` alone. A workspace or system settings file that picks another sign-in (Vertex AI, a Google login) would outrank it, so the session is refused (`connection_auth_overridden`) | The key is never in its environment; `environmentVariableRedaction` is on as well |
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
- **Verifying a server without a models list:** a hand-entered model that passes makes the connection `verified` (`verifiedBy: tool-check`). It stays verified while one of its models has a check the server answered: one that passed, or one that failed later, since such a model is still allowed. Listing it again keeps that, judged only by the models it keeps once the list is emptied. It drops back once no such model is left, for example when the model is removed by hand, or its check now can't reach the server.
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
- **Still to come (Enterprise):** locking a department's profile, so its members can read it but not change or replace it.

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
  - A start that waits in the queue keeps the choice made when it was asked for.
  - An agent session that hits a usage limit mid-session waits for the reset (the owner's decision).
  - As with the provider switch (§8.1), a limit met while a message is still being delivered doesn't switch the role.
  - The factory's own back-off after a failed start isn't part of routing's readiness.
  - Budgets (F10) aren't checked yet.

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

F10 lands in two parts:
- **F10a:** the usage errors, and spend by connection.
- **F10b:** budgets that stop work and ask in the Inbox. It must cover, so nothing is left behind:
  - scopes: run (a session), role, project and everything, each daily or monthly (§8 above);
  - every way new work starts or continues, checked when it is asked for and again when it runs, with work a budget holds kept to run later rather than dropped (a turn already running finishes):
    - a session's start, whatever starts it: the New session form, the PM's tools, role sessions, the factory, automations, forks (whose provider call comes before the launch), handoffs (whose summary comes before the launch) and reviews; a start saved as queued behind a conflict and launched later by the lifecycle hook;
    - a message: sent, queued and delivered later from the outbox (after a turn, or a reconnect), **Send now** steering a turn, delivery that reopens an archived session or resumes one the runner no longer hosts, and an `ask_user` answer sent as a new message;
    - steering and compacting;
    - work that replays itself: restart recovery's continuation (`sendNow`), timed auto-retry, the Inbox's retry, and a role's switch at a usage limit that starts a new session with the last message;
    - the checks loop after a turn: its repair turn is a message; whether its commands stop too is the owner's call;
    - answers to a waiting turn (`session.respond`, from the API, the Inbox or an unattended approval): whether a turn already waiting may finish;
  - routing (§6) passing over a choice its budget has stopped, saying why, as it does at a usage limit; the F8b known limit "Budgets (F10) aren't checked yet" goes then;
  - the Inbox item with its three choices, and work starting again when a new period begins or the limit is raised;
  - how the factory's own daily budget and the existing alert-only budgets fit with budgets that stop work;
  - what spend means at the moment of a check: the ledger is priced again with the current prices, so a new or changed price can move a period's spend without a new turn; unpriced tokens count $0; periods follow the usage timezone; today's alert check waits 1.5 seconds after usage arrives;
  - open questions for the owner before it is built: what happens to the budgets saved today (they only alert); whether the checks loop's commands stop; whether a turn waiting on an answer may finish; and utility jobs (titles, summaries, handoff summaries, follow-up suggestions, read-aloud summaries, the factory's intake): their usage isn't in the ledger today, so they can't count until it is.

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
  - Prices have no effective dates (`asOf` says when a row was checked, and lookup ignores it): a price applies to every turn, before its change too. Gemini 4 Carbon and Argon turns before 2026-12-01 are estimated at the higher new rates. Gemini 3.8 and 3.6 Flash rise on 2027-01-01, and the table needs that change then.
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

### 9.2 Teams

A team is a set of roles and a flow:

- **steps** in order;
- **loops** between two roles until one approves, with a maximum count;
- **gates** where the owner approves before the flow continues (for example a plan and its budget);
- limits (cost per run).

Each project can run teams. Its project manager leads them. Every step's report is a structured item in the project's history and in the Inbox.

Templates and teams are files (`.agent-rishi/teams/<name>.yaml` in a repository, or in the data folder), so they can be versioned, reviewed and copied.

The first built-in team is a planning team: Researcher → Planner ⇄ Reviewer (on a different provider, at most three rounds) → Budget estimator → owner's approval → Task manager, which turns the plan into GitHub issues for the existing project manager and agents.

## 10. Workspaces without code

A project can be a git repository (as today) or a plain workspace: a folder of documents with the same sessions, teams, history and Inbox, but none of the git and pull-request flow. Planning outputs and, in Solo, business work live there.

## 11. Integrations

External services (mail, calendars, issue trackers, stores) connect as MCP servers whose credentials come from the Vault through grants. Each integration's tools declare their action kind (§7). Integrations are enabled per role.

## 12. Media engines

The image engine interface (§12.5 of DESIGN.md) becomes a general media engine interface with `image`, `video` and `speech` kinds, chosen through capabilities and profiles.

## 13. Reports, notifications and approval channels

- Notices become structured reports a person can read at a glance.
- Desktop notifications for what needs the owner.
- **Approval channels.** An approval can also be answered from a chat app the owner already uses. The first channel is the owner's own Telegram agent. Agent Rishi connects **out** to it, so no new listener opens and the 127.0.0.1 rule holds. Only a summary leaves Agent Rishi (what, why, cost), never secrets, code or transcripts. Each approval carries a signed, single-use token that expires.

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
| F16 | Edition releases (`--edition`) and the editions' own work | all |

F1, F3 and F16a can start at once; each step lands as one or more pull requests, each checked with `pnpm verify`.

## 17. Open questions

- Enterprise on Linux: the desktop app (AppImage or deb), or the server with the web UI only, or both?
- macOS: keep building it as today, or stop?
- Which secret manager, if any, a company would plug into the Vault.
