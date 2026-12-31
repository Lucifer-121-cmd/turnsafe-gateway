# TurnSafe Gateway operator guide

**2.0.0-rc.4** · [Client setup](#connect-a-client) · [Routing](#automatic-routing) · [Folding](#folding-strategies) · [Migration](#migration-and-rollback) · [Backups](#backup-and-restore)

One gateway can serve multiple supported clients. Give each client a local key, select a profile, and decide which operations it may send to which provider. CC Switch is optional. The checks use local mock providers, synthetic traffic and optional runs of the installed command-line clients. They establish local behavior only. A working model catalog, an existing attached session or a successful fixture run cannot establish live compatibility or permission to use another client.

**Trying V2 alongside V1?** Keep the original installation and clients untouched. Follow [Migration and rollback](#migration-and-rollback) to use a separate folder and port. Use [Verify](#verify) to exercise synthetic traffic without entering a real provider key or changing any client route.

## Start

**Try a disposable demo first.** From the V2 folder run `npm run demo` with Node.js 24 or newer. The terminal prints a private dashboard link on an automatically chosen loopback port. Activity has four provider rows from three requests. Open the history example to see 120 → 80 turns. The simulated 503 on Demo North is followed by a successful delivery on Demo South. A third request exercises Chat Completions translation. The demo uses fixed local providers. Use synthetic prompts only. Ctrl+C or the 15-minute timeout closes the listeners and removes the temporary data on a normal shutdown. The regular gateway uses the separate persistent settings below.

Requires **Node.js 24+**. The runtime includes its TOML parser and dashboard assets. No package installation is needed. In the root of the checkout or extracted archive, run

```sh
npm start
```

For a new installation, the default data directory is `~/.turnsafe-gateway-v2`. Check the **Data** and **Version** lines in the launch output. Open the **private dashboard link** printed in an interactive terminal. It unlocks the local portal. Treat it as a password. If the terminal is no longer visible, run `npm run portal` in a second terminal in the same folder. Run with the same `--data-dir` if you chose a custom location. To stop the service, press Ctrl+C. **Pause forwarding** leaves management available and keeps the pause across restarts.

### When the port is occupied

The gateway binds to `127.0.0.1`. Its initial port is **20570**. If the port is busy, the terminal asks

```text
The port 20570 is being used. Please type a new port to use:
```

Enter a free whole number from **1 to 65535**. For example, enter `20571`. An out-of-range value or another busy port prompts again. The gateway saves a replacement after a successful bind. The next launch tries that saved port without a prompt. If it is busy too, choose another.

The API URL and dashboard link use the new port. A client intended to use this instance needs its actual port. Leave clients on the original port during an independent trial. Your existing local keys are unchanged. The gateway never edits a client configuration or stops the program owning a busy port.

- To choose and save a port directly, run `npm start -- --port 20571`.
- The order is `--port`, `GATEWAY_PORT`, saved port, then `20570`. A persistent environment override takes precedence on each launch.
- `--headless` or `GATEWAY_HEADLESS=1` fails with an actionable message on a conflict. An interactive launch with closed input exits without saving a failed port.
- Use only one writer per data directory. Starting a second copy of this same gateway requires a separate private folder as well as a separate port.

## Connect a provider

1. On a fresh installation, **Overview** opens the provider form. Later, use **Providers & routing → Add provider**.
2. Enter a name, the [provider protocol](#provider-protocols-and-models), the versioned API root and the upstream key. Examples of API roots are `https://api.example.com/v1` and `https://api.example.com/v1beta`. Leave off endpoint names, credentials, queries and fragments. Use HTTPS for remote providers. Loopback fixtures may use HTTP.
3. Click **Fetch models** and choose a model ID. The gateway requests `/models` with the entered credential or, when editing the same URL, the saved key. Discovery reads up to 1 MiB within 10 seconds and follows no redirects. The list includes local aliases that target listed models. If listing is unsupported, empty or too large, enter an exact model ID or alias. A selection is required to save. The catalog check does not run inference. **Test all** checks enabled providers on demand.
   Set **Context window** and **Auto-compact at** in tokens. They default to **1,000,000** and **950,000**. Use whole numbers and keep the threshold positive and below the window. These are Codex preferences for this provider. They cannot increase upstream capacity. [View the editor](provider.png).
4. Choose the supported client endpoints. Select **Combined** for folding with transient delivery retries, **TurnSafe** for folding alone, or **RelayDesk** for delivery without folding. **Save provider** creates one profile and uses the shared gateway key by default. Choose a provider-specific key when you want a fixed route.
5. **Client setup** shows the one local base URL and key controls. The shared key follows the active profile in Manual mode and the routing pool in automatic modes. Add providers without changing the key in your client. Create more profiles under **Profiles**, or choose **API keys → New key** to issue separate keys for clients.
6. **Client setup → Test inference** is an optional request to the chosen destination. Review the endpoint, model and possible provider destinations before confirming. Inference, fallback attempts and compaction can incur charges.

The dashboard waits for the longest eligible profile timeout plus 10 seconds for the reply. The gateway still enforces the selected profile’s deadline across retries. **Cancel test** stops the dashboard request. If the provider already received it, charges may still apply.

In **Activity**, **Protocol translated** means the gateway converted the outgoing request. Look for **Test request completed** to confirm the reply reached the dashboard. **CLIENT GONE** means the client disconnected. When provider acceptance is unknown, the displayed output estimate includes the profile’s output reserve. Check the attempt timeline before retrying.

**Edit a connection** in **Providers & routing → Edit**. Leave the key blank to keep it when the API root is unchanged. Changing the URL requires re-entering the key. After changing the URL, key or protocol, fetch the catalog for the new connection. Existing providers without a model can still serve requests. Choose a model before saving edits or applying to Codex. A different URL or key starts a new local account namespace. Provider edits affect all associated profiles. Profile edits affect their assigned keys. Review these relationships before changing a destination. The browser receives public settings and omits saved upstream keys.

### Provider protocols and models

**Provider protocol** describes the upstream API. The client chooses its request format by the endpoint it calls. In **Providers & routing → Edit**, select the API the provider actually offers and enable **Convert all client formats**. The preview shows the destination for each client. Save the provider and select your client in **Client setup**.

For example, choose **OpenAI Chat Completions** for a Chat-only service. Codex still calls `/v1/responses`. The gateway sends `/chat/completions` to the provider and converts the reply back into Responses, including streamed deltas. For the reverse direction, select **OpenAI Responses** and point a Chat client at `/v1/chat/completions`. The same conversion works with Messages and Google as the client or provider. Open **Activity** to check a request's actual route.

| Provider setting | Upstream operation | Provider credential |
| --- | --- | --- |
| Native | Use the selected OpenAI endpoints as described below | Bearer header |
| OpenAI Responses | `/responses` | Bearer header |
| OpenAI Chat Completions | `/chat/completions` | Bearer header |
| Anthropic Messages | `/messages` | `x-api-key` and a version header |
| Google Generate Content | `/models/<model>:generateContent` or `:streamGenerateContent` | `x-goog-api-key` |

The gateway appends the operation to the saved root. With **Convert all client formats** on, a specific provider protocol receives all four client formats. In **Native**, select the available upstream endpoints under **Supported endpoints**. Selecting one sends all four formats there. Selecting both keeps matching OpenAI calls direct and sends Messages and Google requests to Responses. No endpoint probes or extra inference calls are needed.

The switch defaults to off. Switching it off restores the saved incoming Responses and Chat Completions permissions. As in RC4, selecting a specific protocol also allows Messages and Google clients and translates enabled formats. Native accepts only the checked OpenAI formats in this case. Model catalogs, extra routes and native compaction stay separate. Conversion cannot provide native compaction on a Chat, Messages or Google service.

When **Convert all client formats** is on and a Responses request goes to another protocol, the gateway can omit the optional hosted `web_search` tool offered alongside function tools with automatic selection. Activity records **Optional web search omitted**. Required search, search as the sole tool and incompatible tools are rejected locally. Use a Responses provider for hosted search.

**Tool namespaces.** A Responses client can supply namespaces of function declarations. For supported translations, V2 assigns distinct request-local aliases and restores the original namespace and function name in client-facing calls. Duplicate or ambiguous declarations fail locally. Unsupported native tools, managed context edits and fixed thinking budgets can require a matching provider protocol.

**Translation has limits.** For a supported cross-protocol call, the gateway normalizes message roles, text, function declarations, tool calls and results, supported media and generation controls, then encodes the destination request. It translates supported JSON replies or server-sent events back into the client format. A stream can end incomplete or fail after an initial delta. Tool IDs, grouping, usage fields, stop reasons, media and error envelopes may differ across APIs. A request can fail locally with `unsupported_parameter` when a feature cannot be represented. Examples include multiple candidates, certain built-in tools, provider-managed files and stateful references. Unknown or provider-specific options can be omitted. Opaque reasoning and signed thinking have no general cross-provider representation. For provider-specific behavior, use the matching format with a pinned profile. On matching Messages or Google calls in a folding mode, the gateway normalizes supported history for local processing, protects provider-specific blocks and rebuilds the original format around any new quotes. Test the actual feature combination with non-sensitive input.

In **Model aliases, fallbacks and reasoning**, set rules per provider.

- **Model aliases** match an exact client ID and map it to one upstream ID. For example, the same client alias can target different permitted models on two providers. Use the provider’s actual model ID for pricing. Supply the requested model explicitly. A preferred model pre-fills Client setup and can supply a missing model on an explicit protocol. Native passthrough can leave a missing model unchanged.
- **Fallback models** are an ordered list on the same provider. In RelayDesk or Combined, a recognized pre-output model rejection such as `model_not_found` can spend a remaining attempt on the next model. The recognized HTTP cases use 400, 404 or 422 with a structured model error. An arbitrary 404, a provider denial or a local translation error cannot trigger model substitution. A fallback can differ in cost, context size or behavior. Model changes are restricted for idempotent, incremental and provider-managed requests.
- **Reasoning effort** defaults to **Use client setting**. An override maps to the selected API’s effort or thinking controls. Model support varies. This setting is separate from how TurnSafe handles older reasoning records.

## Connect a client

In **Client setup**, select the key, then select a compatible client. The displayed address uses the port of this instance. If you use a pool, the panel identifies which enabled profiles support the selected format. The same shared local key can serve several providers. Switch the active profile in Manual mode or configure a routing pool to use multiple providers through that key.

- For Codex, choose [Apply to Codex](#apply-to-codex) to install the settings on this computer. The manual option keeps the local key in an environment variable. Choose a model or alias your provider supports.
- For Claude Code, use the displayed origin for `ANTHROPIC_BASE_URL` and the generated local key for `ANTHROPIC_API_KEY`. The client appends `/v1/messages`.
- For Google, use the origin and send the local key in `x-goog-api-key`. The selected Google model belongs in the operation path.
- For CC Switch or a general HTTP client, select a format and check the complete expected request path before copying the address. Avoid doubling the version prefix.

### Install in a harness

Choose a target under **Install in a harness**, review the path and model, then confirm. This writes to the configuration directory on the machine running TurnSafe. If you open the server dashboard through an SSH port forward, the write stays on the server. The current targets are Codex, Claude Code, Claude Desktop, Gemini CLI, OpenCode, OpenClaw, Hermes, Pi, MiniMax Code, Kimi Code, DeepSeek Harness, Antigravity, Oh My Pi, WorkBuddy, CodeBuddy CLI, GitHub Copilot CLI, ZCode, Qoder CLI, Step Code and Grok Build. Each target displays its protocol, and incompatible targets are disabled for the current route. Codex also has a separate [settings panel](#apply-to-codex) for its model and client preferences.

TurnSafe writes the selected local client key and gateway address into the target config. The provider key remains in the gateway registry. Existing data fields are retained and every replaced file is backed up. Codex and the other targets use CC Switch-compatible atomic replacement. A configured file symlink is followed and preserved, and a missing parent directory is created when the process can access it. JSON, YAML and TOML comments and whitespace may be normalized. Claude Desktop and DeepSeek Harness update their related profile files together. Step Code updates its provider catalog and default selection together. A following key can use a routing pool only when all eligible providers have the same model ID or alias. Choose a pinned key when they differ. Restart a harness if it does not reload settings automatically. New files and backups use mode 0600 on POSIX. The portal confirmation expires after ten minutes, and **Undo changes** checks for edits made after applying before it restores the backups.

TurnSafe resolves these files on the gateway host. If a harness uses a native directory override, set that variable in the environment that launches TurnSafe before opening the portal. Supported overrides include `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `WORKBUDDY_CONFIG_DIR`, `WORKBUDDY_AI_CONFIG_DIR`, `CODEBUDDY_CONFIG_DIR`, `COPILOT_HOME`, `COPILOT_PROVIDERS_CONFIG`, `MINIMAX_DATA_DIR`, `MAVIS_DATA_DIR`, `KIMI_CODE_HOME`, `DSH_HOME`, `QODER_CONFIG_DIR`, `QODERCN_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `OMP_PROFILE`, `PI_PROFILE`, `STEPCODE_CONFIG_DIR`, `STEP_CODING_AGENT_DIR`, `GROK_HOME`, `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH`. The laptop browser’s environment is not used. With an SSH-forwarded portal, the write still happens on the server. The gateway process needs read and write access to the resolved target.

Connecting a production client is optional. You can verify both installed CLIs with [temporary client homes](../VERIFICATION.md#installed-client-checks) while leaving their normal configuration intact.

| Client setting | Value |
| --- | --- |
| Address | Copy the actual listener address. The default origin is `http://127.0.0.1:20570`. A client that appends `/responses` or `/chat/completions` uses the origin plus `/v1`. A client that supplies the whole [API path](#api-routes) uses the origin. Avoid adding `/v1` twice. |
| Credential | A generated local client key, sent in a supported header. Keep provider and dashboard credentials separate. |
| Request | Use uncompressed JSON. Supported inference replies use JSON or server-sent events over HTTP. |
| Model | An exact upstream ID or a configured alias. Google includes the model in the path. |
| Retries | Prefer zero additional attempts in clients and intermediaries when the gateway manages delivery. |

**Direct connection.** Use the gateway’s address and local key in any client that supports the required API format, custom endpoint and authentication header. Different clients can use the same listener. A client that requires a fixed service, WebSockets, a particular login flow or unsupported provider features may need its own integration.

**Optional intermediary.** If an existing CC Switch setup already sends compatible calls to the gateway, leave the harness connected to that listener. For an explicitly planned new connection, use the gateway address and local client key as the intermediary’s provider settings. Avoid routing the gateway back into that same listener. No additional TurnSafe or RelayDesk process is needed. The tests simulate the HTTP intermediary and do not operate an installed CC Switch instance.

### Apply to Codex

[View the Codex panel](codex-integration.png). Run the regular gateway with `npm start`. This feature edits the gateway user's `$CODEX_HOME/config.toml` or, by default, `~/.codex/config.toml` on the **machine running the gateway**. The demo and gateways embedded without a Codex home cannot apply settings.

1. In **Client setup**, choose an active managed key and **Codex**. The route needs Responses enabled. A pinned key keeps the chosen destination. A following key uses the active profile or automatic routing group.
2. Set **Subagents per chat** and click **Save limit** if you changed it. You can also edit the preference in **Profiles**. Saving a profile leaves Codex untouched. The default of **0** disables spawning for new chats. **1** permits the main chat plus one child. The number of simultaneous client requests is controlled separately. For automatic routing, the lowest limit among enabled profiles accepting Responses applies, including zero. A group containing several eligible profiles is edited in **Profiles**.
3. Review the model, context window and auto-compact threshold. **Edit model settings** opens the provider editor. Save to return to this panel. A pool must have a shared model ID or alias across all enabled Responses destinations. Each token setting uses the lowest eligible value. To use a different model, choose a pinned key.
4. Click **Apply to Codex**. Check the file path, local key, model, token settings and subagent preference before confirming. Apply sets `model_provider = "custom"` and writes or replaces the top-level `model`, `model_context_window` and `model_auto_compact_token_limit`. It replaces the entire `[model_providers.custom]` table and its children with the current gateway URL, local credential, Responses settings, HTTP transport and zero client retries. It preserves unrelated provider tables, project settings and comments outside replaced sections. Chat files and databases stay untouched.
5. Restart Codex. Reapply after changing the local port, rotating the key, or changing the model, token settings or subagent preferences. Switching providers does not update the file automatically. Check the limit before using a new route. **Resumed chats can retain old tools.** With Codex CLI 0.180.0, a previously saved `custom` chat resumed by ID with prior history and its earlier spawn declaration. For a provider that disallows subagents, use zero, restart and start a fresh chat. This setting controls Codex defaults. It cannot enforce a provider rule for other clients or a running thread.

**Local credentials and recovery.** Apply writes the selected gateway key as a plaintext `experimental_bearer_token` so no separate environment setup is required. The gateway's upstream key is excluded. The prior file can contain sensitive data. The gateway saves an exact timestamped `config.toml.turnsafe-*.bak` beside it before replacing the file. New files and backups use mode 0600 on POSIX. If the file was absent, there is no prior version to back up. Unchanged settings skip the write. The confirmation expires after ten minutes. **Undo changes** in the same open panel restores a backup within ten minutes, after checking both files for intervening edits. Undo also backs up the version it replaces. Later, stop Codex, keep a private copy of the current file and restore your chosen backup to the same path. Inspect its key and destination before restarting. Manage backup retention locally.

**Manual option.** For another computer or environment-based credentials, expand **Manual setup with an environment variable**, copy the TOML and merge it into the existing file. Supply `TURNSAFE_CLIENT_KEY` to the Codex process. Avoid duplicate tables, old bearer credentials and simultaneous use of the legacy `max_threads` and current `max_concurrent_threads_per_session` spellings. Apply updates the legacy field in place if present. Zero sets `agents.enabled` and `features.multi_agent_v2` to false. Codex needs a positive numeric limit when enabled. See [Codex subagents](https://developers.openai.com/codex/subagents/).

If the file is malformed, uses unsupported inline settings for managed tables, has conflicting selected profile overrides, is inaccessible, or contains an excessive link chain, Apply can refuse to write. Review the file and use manual configuration where appropriate. Never share the configuration, its backups or the private portal link.

### Automatic routing

Keep **Route → Manual** to send following keys to the profile selected under **Active**. A disabled destination returns an error. A pinned key always follows its assigned profile, even when automatic routing is enabled. The read-only environment key is pinned. Its environment profile cannot join an automatic pool.

To opt in, open **Providers & routing → Routing** or the **Route** selector. Choose a mode, check each allowed profile, order them with **Up** and **Down**, and review the destination list before saving. The gateway may send existing conversation history, files and tool results to **any selected provider**. A pool can contain profiles with different modes and limits. Set consistent folding and budget choices on every member when you need consistent treatment.

| Mode | How the first eligible destination is chosen |
| --- | --- |
| Failover | Use the configured priority order. |
| Round robin | Rotate among available profiles independently by inference protocol. |
| Weighted | Rotate in proportion to integer weights from 1 to 100. A 3-to-1 split targets three shares for one member and one for the other over many eligible selections. |
| Least latency | Sample providers without recent successful timings, then prefer the lowest smoothed delivery time. Samples expire after five minutes. |

**Keep sessions on the same profile** defaults to 1,800 seconds. The range is 1–86,400 seconds. A successful delivery can bind a recognized explicit conversation identifier, such as `session_id` or `x-session-id`, to a profile for that local key. The router keeps up to 2,048 bindings in memory. An available binding takes priority over normal scheduling. Routing changes and restarts clear bindings. A key pinned to a profile is the appropriate choice when a destination must stay fixed.

The router skips disabled providers, disallowed client endpoints and unavailable circuits. When a provider or profile has no free concurrency slot, the request waits in that provider's FIFO queue. A ready member in the selected pool is preferred before a request joins a busy provider's queue. Once queued, requests for that provider keep their arrival order. The queue is bounded by the global `--max-inflight` limit, so requests beyond that limit or the shared buffer limit still receive HTTP 503. A provider `429` with `Retry-After` pauses new admissions to that provider while the current request follows its retry policy. The dashboard shows queued requests and each request's wait time in Activity.

The router cannot determine from availability checks whether a particular model or optional parameter will work. It avoids retrying the same account or identical base URL and key through different profiles on one failover chain. The first selected profile limits attempts and overall delivery time. A later profile can impose tighter limits. A temporary failure can move an eligible inference request to another member only while delivery retries are allowed and budget remains, before response headers are sent and without an `Idempotency-Key`. A catalog request uses one eligible destination. Extra routes do not rotate among providers. A configuration revision change during a pooled upload can return HTTP 409.

**Provider-managed state stays on one route.** Examples include continuation IDs, background requests, compaction records, encrypted reasoning, signed thinking and provider-managed cached content. The router uses an established binding where available. Without a binding, it needs a single-member pool or the configured primary in Failover mode. Otherwise the request can return HTTP 503. Pin these clients to the intended profile. Removing a profile or moving it to a different provider removes it from the pool. Removing the last member from an automatic pool restores Manual and clears the active destination until you select one.

**Hard refusals are final.** A structured `client_not_allowed`, authorization failure, exhausted quota or hard session request or turn limit stops delivery. A catalog check cannot establish inference permission. The gateway preserves session identifiers and does not try another route to circumvent a denial. Use only the clients and operations approved by the provider.

## Operating modes

Choose a mode for each profile under **Profiles → Edit**. **Folding requires TurnSafe or Combined.** The default for a new generic provider is RelayDesk.

| Mode | History | Delivery |
| --- | --- | --- |
| RelayDesk | Skips folding and the TurnSafe input cap. | Retries eligible transient failures. Native requests keep their body bytes when no rule changes them. Protocol translation, model mapping and effort overrides can still change a request. |
| TurnSafe | Applies configured history controls to supported inference requests. | Allows eligible history and compaction corrections. Generic network or 5xx retries and model fallback are off. |
| Combined | Applies the same history controls. | Shares a finite budget among transient retries, eligible corrections, model fallback and permitted provider failover. |

The default is **three total attempts**, including the first, and **900 seconds**. Set total attempts to 1 when an operation must never be replayed. A provider may accept or bill work before a connection fails. An upstream `Retry-After` can delay a retry. The gateway preserves an `Idempotency-Key` on identical attempts and restricts changed retries. Extra write operations are single-attempt. Delivery cannot restart after visible output. A waiting heartbeat can commit HTTP 200 before the final result, so inspect the stream’s terminal event and **Activity**.

### Folding strategies

TurnSafe checks each full history, including the first request of a resumed chat. The count includes assistant replies and tool calls. It excludes ordinary user messages. The gateway can only work with the history the client sends. Incremental requests using `previous_response_id` or `conversation` and a final `compaction_trigger` skip local folding. Provider counters can therefore differ from local counts.

| Strategy | What happens to an ordinary sequence of replies |
| --- | --- |
| **Classic** (default) | Start folding after 80 turns. The setting accepts 4–10,000. With Preserve text and Stable on Responses, turns 81–88 use the same eight-turn folded prefix. With Auto, the rolling window normally keeps the latest 80. |
| **Windowed** | Choose a threshold and a retained count between 4 and that threshold. The initial retained target is 70% of the threshold, rounded down, with a minimum of 4. At 80 and 56, a history of 81 turns folds 25, a history of 105 keeps that prefix and 80 recent turns, and 106 folds back to 56. Boundaries are calculated from the current request, so resuming does not require a cache. |
| **Maximal** | Fold every eligible older group on each request, even below 80 turns. Keep the current user request, the latest model exchange with associated reasoning, instructions, pending tool calls and protected state. This can retain fewer than four model turns. The threshold and retained count do not apply. |

Linked calls and results can shift a boundary. Windowed and Maximal determine the boundary independently of the Stable and Auto rolling policies. An enabled input cap can force more changes. See [Reading History](#reading-history) for the actual selection and conversion counts.

Choose **Older history** separately.

- **Preserve text** is the default. It quotes supported reply text, tool arguments, results and references as labeled history in user-role messages. This changes attribution. Treat quoted instructions as untrusted. Media, unsupported files and audio can have omission markers. The result can be larger than the original.
- **[Standalone TurnSafe](#standalone-turnsafe)** uses Classic and counts reasoning items and MCP tool lists toward the recent window. It can leave fewer native replies and calls.
- **Compact** can shorten a transcript and discard information. An eligible structured context error can permit a smaller local retry. This is distinct from a provider compact call.

Session counters use fingerprints scoped by provider, account revision, profile and local key. Without an explicit session identifier, a first user message can serve as a grouping hint for local counters. Similar openings can share a row. The automatic router uses explicit identifiers for affinity.

### Local fold cache

**Profiles → Edit → Cache folded history locally** is off by default. When enabled, the gateway can reuse generated quotes for a matching earlier prefix in the same scope. A changed prefix, tool grouping, session, account, model or relevant profile settings can cause a miss. Original native records come from the current request. The cache does not provide missing conversation history or establish provider-side memory.

The cache stores AES-256-GCM entries under `fold-cache/`, with a separate key at `fold-cache/.key` **in that same directory**. Protect the whole directory. Anyone with both the key and entries can read sensitive quoted material. The limits are 64 entries, 32 MiB overall and 4 MiB per entry. Entries expire after 24 hours and are removed during cache operations. If the cache is unavailable, folding can continue locally.

With both caching and [automatic provider compaction](#optional-provider-compaction) enabled, a successful retry can also leave a matching provider checkpoint in memory. This separate cache holds up to 16 entries or 4 MiB for 15 minutes. Reuse requires an explicit matching session, key, account, controls and prefix. It never writes checkpoints to the disk cache. **Recovery & logs → Clear cache** removes managed cache files, their key and in-memory checkpoints. It leaves session counts and [plaintext archives](#private-fold-archives) in place. Turning caching off stops future use for that profile and may leave older files until clearing or expiry.

### Request size and HTTP 413

Open **Activity** and select the failed row. The gateway receives the complete client upload before it can fold history. Encrypted items and media can make an upload large even when the provider reports fewer tokens. The same byte ceiling applies to the prepared request. Each size is checked independently. Both are separate from the optional [input token limit](#input-token-limit) and the [Codex settings](#apply-to-codex).

| Activity label | What happened | What to do |
| --- | --- | --- |
| **413 · Upload size** | The upload exceeded the local byte ceiling before folding. No provider call occurred. | Compact the chat in the client or review the local size allowance. |
| **413 · Prepared size** | The prepared JSON exceeded the local byte ceiling. The gateway stopped this attempt. | Review the prepared size, attachments and local allowance. |
| **413 · Token limit** | The enabled profile limit rejected protected input that could not fit. | Check **Profiles → Limit input tokens** on the profile that handled the request. |
| **413 · Provider** | The provider or its upstream proxy returned HTTP 413. | Check the provider's payload and context limits. Changing local limits cannot raise them. |

The default is **128 MiB** (134,217,728 bytes). **Near size limit** appears at 85% of this ceiling. The local limit is available as `config.maxBodyBytes` on authenticated `/stats`. Downloaded activity includes `requestBytes`, `preparedBytes`, `maxBodyBytes` and, for a refusal, `limitSource` (`upload`, `prepared`, `tokens` or `provider`). A partial upload shows a lower bound. Local size errors use `gateway_upload_too_large` and `gateway_prepared_too_large`.

On machines with sufficient memory, `npm start -- --max-body-mib 192 --max-buffer-mib 512` allows 192 MiB per body and 512 MiB across active request buffers for that run. The per-body flag takes 1–256 whole MiB and overrides `TURNSAFE_MAX_BODY_BYTES` (1,024–268,435,456 bytes). The shared allowance must accommodate the incoming body and any additional prepared buffer together. Insufficient shared capacity returns 503. Parsing and serialization use additional memory. The switches leave provider limits and folding settings unchanged.

### Input token limit

Open **Request limits** in the dashboard to save the byte ceiling. The default is **128 MiB per request** and **256 MiB shared**. The Large chats preset saves **256 MiB per request** and **1,024 MiB shared**. Custom saved values can reach 512 MiB per request and 4,096 MiB shared. The shared buffer must be at least twice the request size.

The local input cap is **off by default for newly created profiles**. In **Profiles → Edit**, choose **TurnSafe** or **Combined** and enable **Limit input tokens** to apply it. Restored settings and the legacy environment profile can have the cap enabled. Clear the checkbox to disable the check. The gateway still folds by turn count and follows the selected delivery mode. It saves the configured limit for later use. Activity shows estimates for comparison. Provider limits and the gateway's request byte limit still apply.

A turn count measures the shape of history. A token estimate measures its size. A single tool output can be larger than hundreds of short turns. Both checks run on the first request of a resumed conversation.

In **Profiles → Edit**, choose **TurnSafe** or **Combined** and set **Maximum input tokens**. A blank field inherits `TURNSAFE_MAX_INPUT_TOKENS` from the launch environment, normally **230,000**. The range is 1 to **240,000** whole tokens. The environment setting also applies without `--turnsafe-env`. Restart after changing the environment. Profile edits apply to the next request. A 230,000 estimate leaves 20,000 tokens of nominal headroom against a 250,000 input ceiling. Allow extra space for output if your model shares one context window.

1. The gateway assembles the request, including instructions, native history, folded quotes, tool definitions, provider state and any compaction setting. It estimates the complete serialized JSON, charging extra for message and tool framing. Short ASCII words use the larger estimate from two small [word tables](../src/word-ranks.json). It counts punctuation, identifiers, numbers, spaces, encoded reasoning and UTF-8 text separately. The cap is strict on this estimate. It may remove quotes early or miss provider-specific token costs. Hidden instructions, remote media and server-held history cannot be measured locally.
2. TurnSafe tries the normal fold first and removes the oldest complete groups of folded quotes if they can make it fit. If that fails, it can reduce the recent window and use supplied summaries or omission notices for older encrypted reasoning. The latest user request, instructions, tool schemas, the selected native tail and linked tool groups are protected. When quotes leave the outbound request, a notice gives the number omitted. The final estimate includes any notice. Compact mode can already have shortened its own transcript before this check.
3. The gateway saves the selected quotes [privately on disk](#private-fold-archives) before forwarding. If protected content plus any required notice cannot fit, the gateway returns **HTTP 413** (`input_token_limit_exceeded`). Reduce the prompt or schemas, or compact the history in the client. If the copy cannot be saved or verified, **HTTP 507** (`fold_archive_unavailable`) means you should check free space and directory permissions. Neither error sends that attempt. Earlier attempts may have reached the provider. After a streaming heartbeat, check the terminal error event.
4. Unchanged retries reuse the same bytes. Each changed retry gets its own size check. A context-length retry must reduce both bytes and estimated tokens. The gateway can omit its optional compaction field if necessary. Client-supplied compaction settings stay intact.

With the cap on, the gateway estimates the provider format, including model aliases, effort overrides, translated tools, and native Messages or Google settings. It chooses whole quote groups against that estimate. A model fallback rechecks the remaining fold against its new model ID. A final size check can still reject protected content. Incremental requests, a final `compaction_trigger` and the dedicated `/v1/responses/compact` endpoint skip folding. They have no locally folded quotes to remove. **RelayDesk alone**, model catalogs and explicitly enabled extra routes skip this check.

Open **Activity → Request details → History → Input token budget**. **Before adjusting history** is the estimate before a reduced-window fallback. **After adjusting history** and **Prepared input estimate** describe the body selected for delivery. Activity can show the portion attributed to encoded reasoning. At 85% of the cap (195,500 with a 230,000-token limit), Activity shows a warning. **Older items omitted** counts folded messages, so a tool pair can count as two and a Compact transcript can count as one. Exact text comparisons happen before removal. A percentage describes the checked text. It cannot measure model recall. When the local cap is off, the budget shows **Off** and these estimates are informational.

**Provider-reported input** shows the last attempt’s recognized input count, for example `usage.input_tokens` or `usage.prompt_tokens` when visible in a supported JSON or event stream response. Missing usage remains unknown. Large or unsupported response encodings may skip inspection. The **Billing input estimate** uses a separate byte-based cost calculation. It can differ from the conservative size check. Authenticated `/stats` exposes `config.maxInputTokens`, `activity[].history.budget` and `activity[].reportedInputTokens`. The attempt timeline keeps numeric snapshots across retries. Start with `--log` to persist this activity.

[View a sample budget report](input-budget.png) from the simulated provider. The provider reports a fixed test value. The example uses a deliberately small profile cap to trigger the warning.

### Private fold archives

Only omitted quotes go into `fold-archive/` under the data directory (default `~/.turnsafe-gateway-v2`). **These files are plaintext**, including when the keyring protects the provider registry. Treat them like the original conversation. Tool output may contain secrets or untrusted instructions. The gateway never automatically reads these quotes back into a prompt. Your client can still submit its original history on a later request.

To recover a quote locally, open a manifest at `fold-archive/<scope>/<digest>.json`. The scope groups requests by provider account, profile, client key ID and local session fingerprint. Missing or shared session IDs can group several chats. Read each sibling `chunks/<hash>.json` listed in `chunks` in order. Concatenate those arrays and compare their length with `count`. Each record has the zero-based `index` in the pre-removal `input` or `messages` list and the exact folded `item`. The SHA-256 filenames cover the bytes including the final newline. Review the data privately before reusing any text.

There is no automatic expiry. Chunks can be shared by multiple manifests. An interrupted save may leave unreferenced chunks. To clear an archive, stop the gateway and remove the entire chosen scope directory after saving any needed material. Registry backups and restores exclude archives.

### Standalone TurnSafe

Standalone TurnSafe is a per-profile choice within Classic folding. You can compare it with another profile using a separate local key.

1. Open **Profiles → Edit** on the profile your test key uses. Choose **TurnSafe** or **Combined**.
2. Choose **Older history → Standalone TurnSafe**. This selects Classic. Set **Start folding after (turns)** to **80**. Leave the optional input cap and provider compaction off for a simple comparison. Click **Save profile**.
3. Open **Activity → Request details → History** after a request with more than 80 turns. For a folded request, compare the turn count and **Recent window used**. To switch back, restore your previous **Older history** choice and save. Selecting **Preserve text** brings back your saved reasoning policy.

Once folding starts, each reasoning item and MCP tool list takes one place in the recent window alongside replies and calls. A tool result stays with its call and takes no extra place. For example, **123 → 37 turns** can mean 37 replies or calls plus 43 reasoning items filled 80 places. The exact split depends on the input. Linked calls and results, protected records and a minimum of four recent replies or calls can move the boundary.

Recent encrypted reasoning stays intact. For folded reasoning, the gateway quotes a readable summary when supplied. If the encrypted item has no readable summary, the gateway marks it as omitted. The original chat stays unchanged. **Preserve text → Summaries** handles older encrypted data similarly but counts only replies and calls toward its window. RelayDesk alone skips folding. The gateway preserves session identifiers and cannot reset a provider’s session counter.

When resuming, the first full history is checked immediately. A new chat with no replies or calls has zero counted turns. An incremental request using `previous_response_id` or `conversation` retains its supplied history and gets a size check when the cap is enabled. A provider can hold more history than the gateway sees. In the original standalone, session handling and reactions to provider refusals are separate from the initial fold. See [what matched and where the implementations differ](../VERIFICATION.md#standalone-comparison).

See the [profile setting](standalone-settings.png), [120 → 40 example with 40 reasoning items](standalone-history.png) and [separate provider limit notice](standalone-limit.png). These examples use a synthetic provider.

### Encrypted reasoning in Responses

For **TurnSafe** and **Combined**, open **Profiles → Edit → Older history → Preserve text**. These policies govern reasoning supplied by the client. The examples use Classic folding. The [profile preview](reasoning-settings.png) uses example settings.

| Policy | Behavior with an 80-turn window |
| --- | --- |
| **Auto** | Keep encrypted reasoning items in their original positions, including their IDs and summaries. Quote only the older replies, tool activity and other eligible items. Usually 80 recent turns stay unchanged. |
| **Stable** (new profile default) | Keep the same encrypted items. Move the fold boundary less often. For example, at 81 through 88 simple turns the same eight older turns are quoted and 73 through 80 stay unchanged. At 89, the first 16 are quoted. This helps keep earlier inputs consistent as a conversation grows. |
| **Summaries** | In older history, quote any readable summary or mark its absence. Keep recent encrypted items intact. |

On matching Responses requests the gateway treats encrypted reasoning as opaque protocol data. It never decrypts it or quotes ciphertext. Its history policy leaves the client’s storage and inclusion choices alone. A configured effort override can change reasoning controls. Cross-protocol translation cannot preserve arbitrary encrypted data. The client must supply the items on each full-history request. Larger requests can take longer and increase estimated token counts. A provider may discard items if earlier input changed, even when it accepts the request. No preservation policy can recover information removed during client compaction.

On a specific rejection of an older encrypted item, TurnSafe can replace just that item with its available summary or an omission marker. On a general encrypted-content rejection, it can fall back to summaries for the older portion. A context-length rejection can trigger that fallback only if it shrinks the request. There is at most one such reasoning correction within the shared attempt budget. No changed-body retry occurs after visible output, for a rejection identifying a recent item, or with an idempotency key. If the prepared body would exceed the local byte limit, the gateway can drop its optional compaction field and use the smaller summary representation before sending. Oversized incoming requests still fail locally.

**Local Compact** can truncate a transcript and omit older encrypted reasoning. The three policies above apply to Preserve text and Responses only. Chat Completions keeps its own handling. RelayDesk alone skips local folding.

### Optional provider compaction

Provider compaction requires provider support and is separate from the local Compact style. All three controls below start off. They do not alter a client’s own compaction preferences.

| Control | When it matters |
| --- | --- |
| **Profiles → Edit → Provider compaction** threshold | A value from 1,000 to 100,000,000 adds a `context_management` threshold to eligible Responses requests when the client supplied none. Zero leaves this field to the client. A recognized rejection can remove the gateway-added setting on a retry. This field alone does not authorize a separate compact request. |
| **Providers & routing → Edit → Supported endpoints → /v1/responses/compact** | Allows client-initiated compaction on a Native or Responses provider with the Responses endpoint enabled. This dedicated POST goes to one provider once, without local folding. Size checks and spending limits can still apply. The client must keep the returned window in the provider’s expected order. |
| **Profiles → Edit → Provider compaction → Recover from context limit errors** | Allows one automatic recovery sequence on an eligible Responses request after a **structured `context_length_exceeded`** error before visible output. Requires both the provider permission above and a TurnSafe or Combined profile. |

**Budget for automatic recovery.** Leave at least three total attempts for a fresh recovery. The first inference fails, a compact operation sends an eligible span of older input and any text instructions to the same provider, and the final attempt retries with the returned checkpoint and protected tail. Two attempts must still be available when the error occurs. Each provider call can incur charges. An eligible checkpoint already in memory can avoid another compact call.

This recovery needs a self-contained, uncompressed Responses request with a model and a suitable input array. It skips cross-protocol translation, background or incremental requests, item references, client-managed compaction, idempotency keys and histories without a safe span. It preserves linked tool groups and current input. The retry must fit byte and applicable token limits and be smaller in both measures. An unusable, oversized or failed checkpoint stops the recovery. A local input-limit 413, a plain-text error, a provider’s hard turn limit and a client-access refusal do not start this process. The gateway does not run background compaction.

## Dashboard and routes

**Overview** shows throughput, latency, token usage, failovers, active traffic, provider health, capacity and recent recovery events. **Analytics** includes run totals and estimated spending. **Recovery & logs** summarizes profile settings and cached entries. **Sessions** shows recent conversation fingerprints, the latest before-and-after counts, peaks, requests with folding and errors.

![Gateway overview with simulated traffic, provider queues and folding statistics](dashboard-rc4.png)

**Activity** filters by provider, profile, mode, search text, outcome and time. Open a row for its attempt timeline, including available protocol, model, recovery and history information. A failover can create a separate row per destination. Account for this when comparing row counts to client requests. Freeze holds the displayed table while live counters continue.

![Activity showing the outcome and number of attempts for each sample request](activity.png)

**Analytics → Request breakdown** groups up to 250 finished destination rows by provider or model. Filter by provider and start time. The 24-hour filter covers only rows still available in memory. A partial-history notice indicates earlier rows have left the window. P50 and P95 measure end-to-end time for successful deliveries, while Avg first measures time to first response. **Export CSV** writes the current breakdown with generated labels in table order and timings in milliseconds. The [sample analytics view](analytics.png) uses a short synthetic run.

### Download logs

1. Run your test and open **Activity** before restarting the gateway. The table holds up to 250 finished requests plus active ones. Narrow it by provider, time or outcome. Keep successful calls in view if they help explain a failure.
2. Choose **Freeze** to hold the table while traffic continues. Active calls in a frozen view stay unfinished in the file. Choose **Resume** to capture their final outcomes.
3. Click **Download logs**. The browser saves `turnsafe-activity-<UTC timestamp>.json` with the visible rows in table order. No rows means the button is disabled. There is no upload and `--log` is optional.

The report includes the gateway version, timestamps, request outcomes, recognized errors, attempt status and delays, request sizes, [413 sources](#request-size-and-http-413), history counts, input estimates, archive counts and available provider usage. Provider, profile, model and session labels are consistent within a file. It excludes original names, IDs, API keys, addresses, headers, search text, prompts, tool data, replies, reasoning content and raw errors. Review the file before sharing. Include which test you ran and what you expected.

**Export recent JSONL** below the table downloads all recently finished requests with names and model IDs, regardless of filters or Freeze. Both downloads use in-memory activity. Neither reads previous runs from disk.

### Reading History

The provider editor includes **Max**, **Ultra** and **Persistent**. Max is forwarded to supported providers. Ultra follows the Codex client preset and does not enable subagents. Persistent is available for Responses providers and adds the hosted clock plus a 24-hour deadline. It removes fixed effort from that request.

**Requested reasoning effort** is the selected effort after an override. **Provider-reported reasoning effort** appears only when a response explicitly contains a recognized value. The two fields can differ. Neither exposes private reasoning text or proves how much work a model performed.

In **Activity → Request details**, expand **History** below **Estimated cost**. When usage is unavailable, History follows the last available field. This row appears for requests processed by TurnSafe, including Combined mode. Click it or use Enter or Space. The drawer stays expanded as results arrive.

See the [collapsed row](history-collapsed.png), [expanded report](history-folded.png) and [mobile report](history-mobile.png) from the local test provider. The examples use synthetic data and sample prices.

- **7 → 7 turns** means all seven stayed in their original format. A first request may show **0 → 0** because user messages do not count as model turns. Incremental requests can refer to history the gateway never sees.
- **189 → 80 turns** means 109 older turns changed format. With **Preserve text → Auto** and an 80-turn window, a typical request at 81 turns folds one, at 82 it folds two, and at 161 it folds 81. The equivalent number of windows is only a size comparison. Linked tool calls and results can move the boundary.
- **Provider turn limit** appears separately in Request details. For example, a provider can report **105 turns** while TurnSafe shows **123 → 37** locally. A provider may count different items or keep its own history. The gateway displays a number only when it recognizes a clear count in a structured `session_turn_limit_exceeded` error. Diagnostics omit the raw error message. Hard turn and request limits pass through without a retry.
- **Session requests folded** counts requests where TurnSafe converted items, once per processed request in this session, including ones that later failed. Repeated history can appear in many requests. Retries inside the gateway do not add to the count. The detail view captures the session count at the time of processing. Older gateway versions can only show the latest available session count.
- **Items converted** includes tool results and reasoning records. A reply with tool calls can also contain multiple turns in one item. The turn count includes assistant replies and tool calls only.
- **Text parts kept exactly** checks nonempty supported reply text, tool argument strings, custom tool input strings and result text in the converted items. It ignores added labels. It cannot measure the model’s understanding, missing client history, metadata, media fidelity or encrypted reasoning. Compact mode reports detected truncation instead. These checks add counters only to request diagnostics. The optional activity log and export omit message content.
- **Kept intact by TurnSafe** compares the encrypted items in the prepared history with those received from the client. **From older history** counts the ones retained within the folded portion. **Older items with a summary** counts those carrying a readable summary. **Summaries quoted as text** counts separate conversions. **Omitted by TurnSafe** counts encrypted items removed locally, including any with a readable summary.
- **Removed by provider** shows recognized removals reported in the final attempt. **Unknown** means the gateway did not see a usable report. A zero means the provider reported no removals. Neither confirms model recall. Some providers also report which turns are eligible or why items were removed. Large or encoded JSON responses can pass through without inspection. No ciphertext, item IDs or reasoning summaries appear in the activity log.

Gateway token estimates describe the request body. **No context limit set** means no model context size was entered in the gateway’s pricing settings. A client can separately count its own history and summarize it before sending a request. TurnSafe cannot restore details the client has already removed.

### API routes

| Route | Purpose |
| --- | --- |
| `GET /health` or `/healthz` | Local liveness, version and forwarding state. No provider request. |
| `GET /v1/models` | Get one eligible provider’s catalog. The result is provider-specific and can omit gateway aliases. |
| `POST /v1/responses` or `/v1/chat/completions` | Responses or Chat Completions. Enable the incoming endpoint or all client formats. |
| `POST /v1/messages` | Messages format. Select an explicit provider protocol or enable all client formats. |
| `POST /v1beta/models/<model>:generateContent` or `:streamGenerateContent` | Google format. The equivalent `/v1/models/` prefix is also supported. Use a simple model ID and an explicit provider protocol or enable all client formats. Streaming uses server-sent events. |
| `POST /v1/responses/compact` | Client-initiated compact operation. Requires [specific provider permission](#optional-provider-compaction). |
| Other `/v1/*` routes | Require explicit extra-route permission. Skip folding and automatic distribution. |
| `GET /stats` | Activity, session and configuration details for the authenticated profile and account. For an automatic following key this starts from the first enabled member. Use the dashboard for pool-wide information. |
| `/portal` | Local dashboard with separate management authentication. |

Use one generated local key on protected client routes. The gateway accepts `Authorization: Bearer <key>`, `x-api-key`, `x-goog-api-key` or `x-turnsafe-key`. Query string credentials do not authenticate the client. The gateway uses the [configured upstream credential](#provider-protocols-and-models) to contact the provider. All local calls use plain HTTP on loopback. Keep the listener private.

## Storage and operations

The default folder is `~/.turnsafe-gateway-v2`. Override it with `GATEWAY_DATA_DIR` or `--data-dir`. Use a dedicated private directory. On POSIX, the directory requires mode `0700` and private files use `0600`.

| File             | Contents                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config.json`    | Versioned settings, saved port, routing policy, providers, profiles and local keys. **Credentials are plaintext by default.** Stop the gateway and run `npm run keyring` to opt in to Linux Secret Service encryption. |
| `portal.key`     | Local administrator key. The private link carries it in a URL fragment removed on page load. The portal uses an expiring local cookie.                                                                 |
| `sessions.json`  | Bounded local counters only. Changes are batched and flushed on shutdown.                                                                                                                              |
| `usage.json` | Daily token counts and cost estimates. Batched writes flush on shutdown. |
| `fold-cache/` | Optional [encrypted cached quotes](#local-fold-cache) and a separate `.key` stored beside them. |
| `fold-archive/` | [Private plaintext copies](#private-fold-archives) of quotes removed to fit the estimated input limit. No automatic expiry. |
| `activity.jsonl` | Optional redacted request log enabled by `--log`. Rotate externally.                                                                                                                                   |
| `gateway.lock`   | Exclusive writer marker. After an abnormal exit, check that its recorded PID is gone before removing a stale marker.                                                                                   |

Requests are bounded to [128 MiB each](#request-size-and-http-413), 32 simultaneous active or queued calls overall, 12 active calls per provider and a 256 MiB aggregate request-buffer allowance by default. Parsing, stream frames and upstream responses require additional memory. Adjust concurrency with `--max-inflight`, `--per-provider` and `--max-buffer-mib`. Separate timers cover upload, connection, response headers, idle waiting and the full request. Use `npm start -- --help` to list options.

The activity window resets on restart. [Download logs](#download-logs) before stopping. The optional `activity.jsonl` disk log and the full JSONL export include provider labels, profile names and model IDs. Keep these names free of private data.

## Migration and rollback

### Side-by-side trial

**Keep V1 and V2 in separate data directories, even if only one version is running.** V1 normally uses `~/.unified-gateway`. V2 uses `~/.turnsafe-gateway-v2`. A persistent `GATEWAY_DATA_DIR` or `GATEWAY_PORT` override can defeat those defaults. Check the printed folder, port and version on every launch. Avoid sharing a symlink or a synchronized copy of a live data directory.

To try an empty V2 instance while V1 continues to serve existing clients, use an available alternate port. These examples use a POSIX shell and assume the standard paths. Run them from the named checkout. Leave existing clients, CC Switch entries and V1 settings untouched.

```sh
# From the V2 checkout
npm start -- --data-dir "$HOME/.turnsafe-gateway-v2" --port 20571
```

For the private dashboard link in a separate terminal, run `npm run portal -- --data-dir "$HOME/.turnsafe-gateway-v2"` from V2. A fresh instance has an empty registry. Use the [local verification commands](#verify) for a mock-only evaluation. No populated registry is required.

### Copy saved V1 settings with an encrypted backup

This is optional. The following sequence transfers the provider registry, saved profiles, local client keys, running state and port. It leaves V1’s files in place. A backup contains sensitive credentials. Use a private directory and a new filename. If the V1 installation uses a custom data directory, substitute its actual path **only in the V1 backup command**.

1. From the V1 checkout, export saved configuration with a long, unique passphrase. The backup command is read-only with respect to the running registry. Keep the passphrase separate from the file.

```sh
# From V1
npm run backup -- "$HOME/turnsafe-v1.ugbackup" --data-dir "$HOME/.unified-gateway"
```

2. From the V2 checkout, preview the backup before applying it. Verify the counts, source port and destination storage policy. The preview does not replace settings. If Linux keyring protection is desired, enable it on the stopped V2 destination before applying the restore. Otherwise the restored credentials are written in the default private plaintext registry.

```sh
# From V2
npm run restore -- "$HOME/turnsafe-v1.ugbackup" --data-dir "$HOME/.turnsafe-gateway-v2"
```

3. Stop the V2 destination, let its active requests finish and ensure no other writer is using that directory. **Applying replaces its saved configuration and can reactivate keys.** If V2 already has a configuration, the command first saves a rollback backup under that directory using the same passphrase. Preserve that file privately.

```sh
# From V2, only after reviewing the preview
npm run restore -- "$HOME/turnsafe-v1.ugbackup" --data-dir "$HOME/.turnsafe-gateway-v2" --apply
npm start -- --data-dir "$HOME/.turnsafe-gateway-v2" --port 20571
```

4. The restored registry includes the old port, so specify the separate port explicitly for the first side-by-side launch. Confirm **Version**, **Data**, **API**, forwarding state, profiles and key assignments. Existing profiles keep saved values. Older profiles missing the reasoning or input-limit fields retain the legacy Auto and enabled defaults. Missing V2 protocol, strategy and routing settings become Native, Classic and Manual. New managed profiles use Stable with the cap off. No live provider test is necessary to inspect these settings.
5. A client continues to use its existing route until its connection settings change. For a deliberate cutover, use the intended gateway’s address and a local key from that instance. If reusing the V1 port, stop V1 first. Never run both listeners on the same port or point either version at the other version’s data directory.

**Rollback** means stopping V2 and returning to the original V1 checkout, data directory and client settings. Start V1 only if it was stopped. V2 changes do not propagate back to V1. The V2 folder can still contain sensitive copies of credentials, cached quotes and plaintext archives. Review them before retiring a trial. An encrypted settings backup excludes activity, usage, sessions, the portal key, folder encryption keys, cache and conversation archives.

### Earlier proxies and environment profiles

**TurnSafe Proxy 0.x.** The original [legacy branch](https://github.com/Lucifer-121-cmd/turnsafe-gateway/tree/legacy) uses a different entry point. Keep its settings and session files separate. V2 uses `src/cli.mjs`, requires Node.js 24 or newer and defaults to port 20570. The legacy proxy used 20128. V2 preserves session identifiers, and provider hard limits remain in effect.

**RelayDesk.** Preview the source file first. The second command writes the new registry and must run while TurnSafe Gateway is stopped.

```sh
npm run import -- /path/to/relaydesk/config.json
npm run import -- /path/to/relaydesk/config.json --apply
```

Imported providers get RelayDesk profiles and pinned keys. The importer keeps revoked keys revoked, enables existing extra-route compatibility and reports duplicate providers or colliding keys. It leaves the old files untouched. Old retry and session settings are excluded. Imported profiles use a finite three-attempt default. Choose an active profile separately for following keys.

**TurnSafe environment profile.** To expose a read-only environment connection, supply `TURNSAFE_API_KEY`, `TURNSAFE_UPSTREAM_API_KEY` and `TURNSAFE_UPSTREAM` in the launch environment and run `npm start -- --turnsafe-env`. The legacy upstream key alias `XINGCHI_API_KEY` is accepted. The API root must be explicit and the local key must contain at least 24 printable, non-space ASCII characters. The environment connection honors `TURNSAFE_KEEP_TURNS` and `TURNSAFE_FOLD_STYLE`. It never writes those credentials to the new registry. For an editable connection, add a managed provider in the dashboard instead. Legacy session state and the optional third-party bundle gate remain separate.

The legacy environment profile defaults to Auto and input limiting enabled. Set `TURNSAFE_INPUT_LIMIT_ENABLED=0` to disable only this cap. Set `TURNSAFE_FOLD_STYLE=standalone` for the legacy window on the environment profile. To switch back, set `TURNSAFE_FOLD_STYLE=lossless` for Preserve text or `TURNSAFE_FOLD_STYLE=compact` for Compact before restarting. In Preserve text, `TURNSAFE_REASONING_POLICY` accepts `auto`, `stable` and `summaries`. The optional `TURNSAFE_COMPACT_THRESHOLD` defaults to 0. Set `TURNSAFE_NATIVE_COMPACT=1` to allow client requests to the standalone compaction endpoint.

## Verify

```sh
npm run check
npm test
npm run verify:budget
npm run verify:offline
npm run verify
npm run verify:load
```

The first four commands run with Node.js and npm alone. The tests use fake credentials, disposable data and an in-memory HTTP transport. `npm run verify:budget` includes an oversized request and checks the exact retained text, linked pairs, private archive, warning and refusal paths. `npm run verify:offline` checks identical delivery and archive deduplication directly and through a simulated intermediary. `npm run verify` repeats the launch and intermediary checks over loopback sockets and runs the full TCP test suite. It never invokes a real provider or edits CC Switch.

`npm run verify:load` runs an HTTPS loopback test with a temporary certificate created by OpenSSL. It sends 288 synthetic inference requests in batches of eight, split equally between Auto and Standalone TurnSafe profiles. It makes no live model calls. See [verification results](../VERIFICATION.md) for the test scope and limits.

Optional `npm run verify:codex-resume` creates a synthetic `custom` chat, applies a local mock route, resumes the same chat by ID and checks new-chat tool declarations at zero and one. The fixture uses a temporary Codex home, never executes a spawn request and cleans up on exit.

For a large-chat regression check, run `npm run verify:large-resume`. The installed Codex CLI receives a synthetic 148-turn history from a local mock, then resumes it through the gateway. This exercises an upload above the previous 32 MiB ceiling with **Limit input tokens** off. The test checks that the oldest reply and all 148 opaque placeholders reach the mock on the first attempt, with no token evictions. Allow extra memory and temporary disk space for this check.

Optional `npm run verify:clients` exercises installed Codex and Claude Code CLIs with mock endpoints, generated keys, and isolated client homes. Run `npm run verify:clients -- codex` or `npm run verify:clients -- claude` for just one. `npm run verify:client-history` additionally uses the installed Codex CLI to read a tiny generated image 120 times. It checks every outgoing request for paired tool records and image preservation.

Optional UI checks run with an existing local installation of the named tool. Set `JSDOM_PATH` to a jsdom package directory and run `npm run verify:dom`. For actual Chromium, set `PLAYWRIGHT_PATH` to a Playwright package directory and optionally `CHROMIUM_PATH` to a browser executable, then run `npm run verify:browser`. Set `GATEWAY_SCREENSHOTS` to a private output directory to capture the test pages. The gateway itself needs none of these packages.

## Reliability, usage and credential protection

- **Passive provider health** uses completed gateway requests only. It has no background polling. The dashboard’s explicit connection and inference tests do send requests. The default circuit opens after five recent transport/5xx failures in one minute and cools down for 30 seconds. One normal client call becomes the half-open recovery probe. Provider settings allow thresholds of 1–30 failures and cooldowns of 5–900 seconds. Automatic routing can skip an open circuit. A pinned client can receive HTTP 503 with `Retry-After` while it is open. Authentication, validation and quota responses do not trip the transport circuit. Health is per provider account revision and in-memory only. **Reset health** clears the selected circuit state plus routing latencies and session bindings for affected accounts. It does not change the provider’s own limits or erase usage totals.
- **Latency** records request times from actual gateway traffic. The dashboard shows p50/p95 samples by provider alongside first-response timings. These figures come from gateway traffic. Counts reset on restart.
- **Pricing** is optional and user-supplied. Add an exact model ID, dollars per million input tokens, dollars per million output tokens and an optional context limit in **Providers & routing → Edit → Pricing and context**. Catalog discovery does not verify model prices or context sizes.
- **Usage** shows provider-reported token counts when available. Fallback estimates use UTF-8 bytes divided by four and are approximate. Tokenization and billing vary by provider. Multimodal, cached, tool, thinking or provider-specific billing may differ. Missing data is labelled estimated or unpriced. Failed calls can be billable even when usage was not returned.
- **Daily profile caps are estimates.** Before an inference call, the gateway reserves estimated input and output at the saved rates across the allowed attempts. Configure rates on every eligible provider for each actual upstream model, including fallback models. Each profile has its own estimate. A smaller explicit output limit reduces the reservation. If a model is unpriced and a cap is active, the gateway rejects the call locally until you set prices or remove the cap. Reported usage is reconciled afterward. Actual usage may exceed the reservation. Requests to explicitly enabled pass-through endpoints are not included in these model-level estimates.
- **Concurrency** is bounded globally, per provider and optionally per profile. Requests wait FIFO for a slot while their overall request deadline remains active. A profile concurrency setting of zero uses its per-provider limit. Different provider records have independent provider queues and can run at the same time. Use one provider record per separately provisioned account. Profiles on the same provider record share its limit. Duplicating the same upstream key in another record can increase gateway-side parallelism, but it does not add upstream quota and can still hit the provider's shared rate limit.

The private `usage.json` contains only date, provider/profile identifiers, account revision, model ID, token counts, price status and estimated dollars. It never stores prompt text, request bodies, secrets or raw conversation identifiers. It is bounded and retains recent totals for up to 90 days.

### Protecting credentials

By default, upstream and client keys are stored as plaintext in the mode-0600 `config.json` under the mode-0700 data directory. Linux users who have an unlocked Secret Service and the `secret-tool` utility can opt in by stopping the gateway and running `npm run keyring`. The command verifies a new keyring item, encrypts the registry, then removes `portal.key`. The next launch prints a new private dashboard link. Startup and management commands require the keyring to be unlocked. If it is unavailable, the gateway fails closed without making a plaintext fallback.

Keyring protection helps if a data file is copied without the user session. It does not protect an active, compromised account or gateway process. Anyone who can access both the file and the unlocked keyring can decrypt it. Setup is explicit and does not run automatically.

### Backup and restore

Backups use AES-256-GCM with a passphrase-derived key. Enter a long, unique passphrase at the hidden terminal prompt or use a separately protected mode-0600 passphrase file. Store the encrypted backup and passphrase separately. A lost passphrase cannot be recovered.

`npm run backup -- FILE` writes a new encrypted file and refuses to overwrite one. `npm run restore -- FILE` verifies and previews the provider, profile, key and port changes. After the destination gateway stops, `npm run restore -- FILE --apply` replaces its saved configuration. If a configuration already exists, the command first writes a rollback backup using the same passphrase. Restore keeps the destination’s current keyring/plaintext policy. It may reactivate old keys. Session history, usage totals, activity logs, the portal administrator key, archives, cached quotes and provider checkpoints are excluded. Existing files outside the registry remain in place. For a V1 upgrade, follow [Migration and rollback](#migration-and-rollback).

#### Commands

```sh
npm run backup -- /safe/place/gateway.ugbackup
npm run restore -- /safe/place/gateway.ugbackup # preview
npm run restore -- /safe/place/gateway.ugbackup --apply # after stopping
```
