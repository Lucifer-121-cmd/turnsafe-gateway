# TurnSafe Gateway operator guide

[Quick start](../README.md#quick-start) · [Client setup](#connect-a-client) · [Modes](#operating-modes) · [History](#reading-history) · [Migration](#migration-and-rollback) · [Backups](#backup-and-restore)

TurnSafe Gateway exposes one local API for RelayDesk delivery, TurnSafe conversation handling, or both. Run a direct harness and CC Switch against the same gateway. Use a following key to change destinations centrally, or pin each client to a particular profile.

## Start

Requires **Node.js 24+**. The runtime has no third-party dependencies and the dashboard assets are bundled. In the root of the checkout or extracted archive, run

```sh
npm start
```

Open the **private dashboard link** printed in the terminal. It unlocks the local portal. Treat it as a password. If the terminal is no longer visible, run `npm run portal` in a second terminal in the same folder. Run with the same `--data-dir` if you chose a custom location. To stop the service, press Ctrl+C. **Pause forwarding** leaves management available and keeps the pause across restarts.

### When the port is occupied

The gateway binds to `127.0.0.1`. Its initial port is **20570**. If the port is busy, the terminal asks

```text
The port 20570 is being used. Please type a new port to use:
```

Enter a free whole number from **1 to 65535**. For example, enter `20571`. An out-of-range value or another busy port prompts again. The gateway saves a replacement after a successful bind. The next launch tries that saved port without a prompt. If it is busy too, choose another.

The API URL and dashboard link use the new port. Update any external client or CC Switch entry still using the old port. Your existing local keys are unchanged. The gateway never edits a client configuration or stops the program owning a busy port.

- To choose and save a port directly, run `npm start -- --port 20571`.
- The order is `--port`, `GATEWAY_PORT`, saved port, then `20570`. A persistent environment override takes precedence on each launch.
- `--headless` or `GATEWAY_HEADLESS=1` fails with an actionable message on a conflict. An interactive launch with closed input exits without saving a failed port.
- Use only one writer per data directory. Starting a second copy of this same gateway requires a separate private folder as well as a separate port.

## Connect a provider

1. On a fresh install, **Overview** opens the provider form. For additional connections use **Providers → Add provider**.
2. Enter a recognizable name, the API root such as `https://api.example.com/v1` and its provider key. Omit endpoint names like `/responses`. Only HTTPS is accepted for remote providers. Loopback test providers can use HTTP.
3. **Test connection** makes one authenticated `GET /models`. The gateway follows no redirects and checks for a JSON model list within 10 seconds and 1 MiB. You can save if the provider does not implement listing. Choose a suggested model or enter one manually. The preferred model is a client setup hint. A request’s model stays unchanged.
4. Choose supported endpoints and the operating mode. **Save provider** creates a profile and a local key. Copy the client URL and local key from **Client setup**.
5. The first provider on a fresh install gets a key that follows the active profile. Later provider additions get pinned keys. Change the active profile in **Overview → Switch profile**. Create more profiles for the same provider under **Profiles**, or use **API keys → New key** to issue a separate local key for each client.
6. For an optional live check, open **Client setup → Test inference**. Confirm the destination, endpoint and model. This sends a short request that may incur provider charges. The dashboard separates model catalog checks from actual deliveries.

**Editing a saved connection.** Open **Providers → Edit**. Change the name, base URL, key, preferred model or allowed endpoints. A blank key keeps the existing key when the URL is unchanged. For a different URL, supply the key again. A new endpoint or key starts a fresh local session namespace. Provider edits affect all associated profiles on their next requests. They leave client keys intact. The saved upstream key is never sent back to the browser. Edit the profile separately to change its mode, attempt budget or history settings.

**Changing destinations.** The active selection applies to all following keys. A new request may send existing conversation history to the selected provider. Review the destination and affected clients in the confirmation. A pinned key stays with its profile when the active profile changes. A disabled or missing destination returns an error. There is no automatic failover. In-flight requests finish with their original provider, policy and credentials, including any retries.

**Provider client restrictions.** A provider can return a valid model catalog and still refuse an inference client. HTTP 403 with `client_not_allowed` means the provider refused that client. Compare the working route with the approved clients for the provider. The gateway passes the refusal through without retrying. A working attached session does not prove that a new CLI, the dashboard check or another harness will be accepted.

## Connect a client

| Setting        | Value                                                                          |
| -------------- | ------------------------------------------------------------------------------ |
| Base URL       | `http://127.0.0.1:20570/v1` by default. Copy the actual URL from Client setup. |
| API key        | A generated **local client key**. Keep portal and upstream keys separate.      |
| Format         | Responses or Chat Completions over HTTP, with JSON or server-sent events       |
| Model          | The exact model ID supported by the selected provider                          |
| Client retries | Prefer zero retries in outer clients if gateway retries are enabled            |

**Direct harness.** Use the settings above in the harness’s compatible provider configuration. Use the same key and base URL for all three modes. A query to the model endpoint can check the selected route. This example uses a Bash or Zsh terminal and keeps the local key out of command history.

```sh
base=http://127.0.0.1:20570
printf 'Gateway client key: '
read -r -s GATEWAY_CLIENT_KEY
printf '\n'
printf 'Authorization: Bearer %s\n' "$GATEWAY_CLIENT_KEY" |
  curl -fsS --header @- "$base/v1/models"
unset GATEWAY_CLIENT_KEY
```

**CC Switch.** Add a custom provider with the gateway URL and local key. Choose the supported output format for that connection. If CC Switch already runs a local listener, leave the harness pointed to that listener. CC Switch sends the compatible request to the gateway. A client using another wire format needs conversion in the client or CC Switch. Never set the gateway’s own upstream back to the client-facing listener.

```text
Harness ────────────────┐
                        ├─ Gateway /v1 ─ Coordinator ─ Selected provider
Harness ─ CC Switch ────┘                    │
                                TurnSafe + RelayDesk
```

Both engines are in-process modules. Only the coordinator makes inference attempts. No separate TurnSafe or RelayDesk listeners are required.

## Operating modes

| Mode      | Request handling                                                   | Replay policy                                                                                                      |
| --------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| RelayDesk | Preserves request bytes. Default on newly added generic providers. | Temporary failures can retry within the shared budget.                                                             |
| TurnSafe  | Processes supported JSON conversation history.                     | Only history or compaction corrections can use another attempt. Generic 5xx and network retries are disabled. |
| Combined  | Prepares history and handles delivery.                             | Identical byte replay and permitted request corrections share the same finite budget. |

**Delivery.** Profiles default to three total attempts, including the first, and 900 seconds overall. Set attempts to 1 to disable all replays. The gateway respects `Retry-After`, preserves a supplied `Idempotency-Key` on identical attempts and never repeats a request after releasing output. An upstream can still accept or bill work before a connection fails. Additional write routes are single-attempt. An SSE heartbeat may commit HTTP 200 before the answer. Check the terminal event and Activity for the final outcome. Incomplete responses and interruptions are tracked separately.

**History.** TurnSafe checks each full request, including a resumed chat. Each assistant reply or tool call counts as one turn. **Start folding after (turns)** defaults to 80 and accepts 4–10,000. The normal fold starts at 81. The input cap can trigger a fold earlier. Older supported content is labeled and represented as user-role history. This changes attribution and may affect model behavior. Instructions encountered in quoted content remain untrusted. System and developer messages retain their order.

- **Preserve text** keeps long string replies, text parts, tool arguments, results and supported references. It does not guarantee byte-for-byte equivalence, a smaller token count or full media fidelity. Opaque reasoning, inline files without a usable reference and unsupported audio can have omission markers.
- **[Standalone TurnSafe](#standalone-turnsafe)** uses the original proxy’s window calculation for reasoning and tool lists. It can keep fewer recent replies and calls in their original format.
- **Compact** truncates older material and may discard information. On a structured `context_length_exceeded` error, it can try a smaller compact representation within the same budget, only when the payload shrinks and no idempotency key is present.
- The gateway leaves provider session identifiers intact. It passes through hard session, quota and authorization errors. Incremental requests with `previous_response_id` or `conversation` keep their original history. No proxy can reconstruct content already omitted by a client.
- Local session counters use fingerprints scoped by provider, account revision, profile and local key ID. Without a conversation ID, the first available user message is a best-effort grouping hint. Similar openings can share a row. These counters are local observations, independent of provider billing.

### Input token limit

The local input cap is enabled by default for TurnSafe and Combined profiles. In **Profiles → Edit**, clear **Limit input tokens** to disable this check for that profile. The gateway still folds by turn count and follows the selected delivery mode. It saves the configured limit for later use. Activity shows estimates for comparison. Provider limits and the gateway's request byte limit still apply.

A turn count measures the shape of history. A token estimate measures its size. A single tool output can be larger than hundreds of short turns. Both checks run on the first request of a resumed conversation.

In **Profiles → Edit**, choose **TurnSafe** or **Combined** and set **Maximum input tokens**. A blank field inherits `TURNSAFE_MAX_INPUT_TOKENS` from the launch environment, normally **230,000**. The range is 1 to **240,000** whole tokens. The environment setting also applies without `--turnsafe-env`. Restart after changing the environment. Profile edits apply to the next request. A 230,000 estimate leaves 20,000 tokens of nominal headroom against a 250,000 input ceiling. Allow extra space for output if your model shares one context window.

1. The gateway assembles the request, including instructions, native history, folded quotes, tool definitions, provider state and any compaction setting. It estimates the complete serialized JSON, charging extra for message and tool framing. Short ASCII words use the larger estimate from two small [word tables](../src/word-ranks.json). It counts punctuation, identifiers, numbers, spaces, encoded reasoning and UTF-8 text separately. The cap is strict on this estimate. It may remove quotes early or miss provider-specific token costs. Hidden instructions, remote media and server-held history cannot be measured locally.
2. TurnSafe tries the normal fold first and removes the oldest complete groups of folded quotes if they can make it fit. If that fails, it can reduce the recent window and use supplied summaries or omission notices for older encrypted reasoning. The latest user request, instructions, tool schemas, at least four recent turns and linked tool groups are protected. When quotes leave the outbound request, a notice gives the number omitted. The final estimate includes any notice. Compact mode can already have shortened its own transcript before this check.
3. The gateway saves the selected quotes [privately on disk](#private-fold-archives) before forwarding. If protected content plus any required notice cannot fit, the gateway returns **HTTP 413** (`input_token_limit_exceeded`). Reduce the prompt or schemas, or compact the history in the client. If the copy cannot be saved or verified, **HTTP 507** (`fold_archive_unavailable`) means you should check free space and directory permissions. Neither error sends that attempt. Earlier attempts may have reached the provider. After a streaming heartbeat, check the terminal error event.
4. Unchanged retries reuse the same bytes. Each changed retry gets its own size check. A context-length retry must reduce both bytes and estimated tokens. The gateway can omit its optional compaction field if necessary. Client-supplied compaction settings stay intact.

This applies to Responses and Chat Completions. Incremental requests, a final `compaction_trigger` and the dedicated `/v1/responses/compact` endpoint keep their original bytes when they fit. They have no locally folded quotes to remove. **RelayDesk alone**, model catalogs and explicitly enabled extra routes skip this check.

Open **Activity → Request details → History → Input token budget**. **Before adjusting history** is the estimate before a reduced-window fallback. **After adjusting history** and **Prepared input estimate** describe the body selected for delivery. Activity can show the portion attributed to encoded reasoning. At 85% of the cap (195,500 by default), Activity shows a warning. **Older items omitted** counts folded messages, so a tool pair can count as two and a Compact transcript can count as one. Exact text comparisons happen before removal. A percentage describes the checked text, not model recall. When the local cap is off, the budget shows **Off** and these estimates are informational.

**Provider-reported input** shows the last attempt's `usage.input_tokens` or `usage.prompt_tokens` when visible in a supported JSON or event stream response. Missing usage remains unknown. Large or unsupported response encodings may skip inspection. The **Billing input estimate** still uses the separate byte-based cost calculation. It can differ from the conservative size check. Authenticated `/stats` exposes `config.maxInputTokens`, `activity[].history.budget` and `activity[].reportedInputTokens`. The attempt timeline keeps numeric snapshots across retries. Start with `--log` to persist this activity.

[View a sample budget report](input-budget.png) from the simulated provider. The provider reports a fixed test value. The example uses a deliberately small profile cap to trigger the warning.

### Private fold archives

Only omitted quotes go into `fold-archive/` under the data directory (default `~/.unified-gateway`). **These files are plaintext**, including when the keyring protects the provider registry. Treat them like the original conversation. Tool output may contain secrets or untrusted instructions. The gateway never automatically reads these quotes back into a prompt. Your client can still submit its original history on a later request.

To recover a quote locally, open a manifest at `fold-archive/<scope>/<digest>.json`. The scope groups requests by provider account, profile, client key ID and local session fingerprint. Missing or shared session IDs can group several chats. Read each sibling `chunks/<hash>.json` listed in `chunks` in order. Concatenate those arrays and compare their length with `count`. Each record has the zero-based `index` in the pre-removal `input` or `messages` list and the exact folded `item`. The SHA-256 filenames cover the bytes including the final newline. Review the data privately before reusing any text.

There is no automatic expiry. Chunks can be shared by multiple manifests. An interrupted save may leave unreferenced chunks. To clear an archive, stop the gateway and remove the entire chosen scope directory after saving any needed material. Registry backups and restores exclude archives.

### Standalone TurnSafe

The **1.3.1-rc.5** trial includes a per-profile setting. Run it alongside an existing proxy with a [separate port and data directory](#migration-and-rollback). Confirm the version in the dashboard, add the provider there and connect your test client to the trial URL and local key.

1. Open **Profiles → Edit** on the profile your test key uses. Choose **TurnSafe** or **Combined**.
2. Set **Start folding after (turns)** to **80** and choose **Older history → Standalone TurnSafe**. For the provider that needs the cap, keep **Limit input tokens** checked and enter **230000**. For the other providers, clear the checkbox so they use the normal fold without the local cap. Leave the provider compaction threshold at **0** during a folding comparison. Click **Save profile**.
3. Open **Activity → Request details → History** after a request with more than 80 turns. For a folded request, compare the turn count and **Recent window used**. To switch back, restore your previous **Older history** choice and save. Selecting **Preserve text** brings back your saved reasoning policy.

Once folding starts, each reasoning item and MCP tool list takes one place in the recent window alongside replies and calls. A tool result stays with its call and takes no extra place. For example, **123 → 37 turns** can mean 37 replies or calls plus 43 reasoning items filled 80 places. The exact split depends on the input. Linked calls and results, protected records and a minimum of four recent replies or calls can move the boundary.

Recent encrypted reasoning stays intact. For folded reasoning, the gateway quotes a readable summary when supplied. If the encrypted item has no readable summary, the gateway marks it as omitted. The original chat stays unchanged. **Preserve text → Summaries** handles older encrypted data similarly but counts only replies and calls toward its window. RelayDesk alone skips folding. The gateway preserves session identifiers and cannot reset a provider’s session counter.

When resuming, the first full history is checked immediately. A new chat with no replies or calls has zero counted turns. An incremental request using `previous_response_id` or `conversation` retains its supplied history and still gets a size check. A provider can hold more history than the gateway sees. In the original standalone, session handling and reactions to provider refusals are separate from the initial fold. See [what matched and where the implementations differ](../VERIFICATION.md#standalone-comparison).

See the [profile setting](standalone-settings.png), [120 → 40 example with 40 reasoning items](standalone-history.png) and [separate provider limit notice](standalone-limit.png). These examples use a synthetic provider.

### Encrypted reasoning in Responses

For **TurnSafe** and **Combined**, open **Profiles → Edit → Older history → Preserve text**. Choose how to handle reasoning supplied by the client. The [profile preview](reasoning-settings.png) uses example settings.

| Policy | Behavior with an 80-turn window |
| --- | --- |
| **Auto** (default) | Keep encrypted reasoning items in their original positions, including their IDs and summaries. Quote only the older replies, tool activity and other eligible items. Usually 80 recent turns stay unchanged. |
| **Stable** | Keep the same encrypted items. Move the fold boundary less often. For example, at 81 through 88 simple turns the same eight older turns are quoted and 73 through 80 stay unchanged. At 89, the first 16 are quoted. This helps keep earlier inputs consistent as a conversation grows. |
| **Summaries** | In older history, quote any readable summary or mark its absence. Keep recent encrypted items intact. |

The gateway passes encrypted reasoning through as opaque protocol items. It never decrypts them, saves them for later requests, or adds them to a text transcript. It leaves the client's `include`, `store`, reasoning preferences and session identifiers alone. The client must supply the items on each full-history request. Larger requests can take longer and increase estimated token counts. A provider may discard items if earlier input changed, even when it accepts the request. No preservation policy can recover information removed during client compaction.

On a specific rejection of an older encrypted item, TurnSafe can replace just that item with its available summary or an omission marker. On a general encrypted-content rejection, it can fall back to summaries for the older portion. A context-length rejection can trigger that fallback only if it shrinks the request. There is at most one such reasoning correction within the shared attempt budget. No changed-body retry occurs after visible output, for a rejection identifying a recent item, or with an idempotency key. If the prepared body would exceed the local byte limit, the gateway can drop its optional compaction field and use the smaller summary representation before sending. Oversized incoming requests still fail locally.

**Local Compact** can truncate a transcript and omit older encrypted reasoning. The three policies above apply to Preserve text and Responses only. Chat Completions keeps its own handling. RelayDesk alone forwards the original request body.

### Optional provider compaction

Keep both options off unless the provider and client support native compaction. These settings work independently. Neither changes the client's own auto-compaction settings.

- **Profiles → Edit → Provider compaction** defaults to 0. A positive threshold (1,000 tokens or more) adds `context_management` to eligible Responses calls when the client has not supplied that field. If the provider explicitly rejects the gateway's setting, one attempt can remove it. TurnSafe leaves incremental requests and a final client `compaction_trigger` intact.
- **Providers → Edit → Supported endpoints → /v1/responses/compact** enables a separate client-initiated POST when Responses is enabled. The gateway passes the complete window through unchanged, sends it once, and applies the profile's spending checks. The general extra-routes switch does not enable this endpoint. Users who relied on that general switch in 1.2 should enable this route explicitly after upgrading.

No background compaction request is made. The client must use the returned window, including any compaction items, in the order the provider specifies. TurnSafe keeps those records structured when later requests need folding. Check support with the provider before enabling either option. A successful model-list request does not establish support.

## Dashboard and routes

**Overview** shows the active profile, live request totals, delivery times and engine actions. **Activity** filters by provider, profile, mode, text, outcome and time. Open a row for the full attempt timeline. Each time is measured from the start of the request. Freeze holds the displayed table while live counters continue. **Sessions** shows the latest 100 tracked conversations, their original and unchanged turn counts, peaks, requests with folding and errors.

![Activity showing the outcome and number of attempts for each sample request](activity.png)

### Download logs

1. Run your test and open **Activity** before restarting the gateway. The table holds up to 250 finished requests plus active ones. Narrow it by provider, time or outcome. Keep successful calls in view if they help explain a failure.
2. Choose **Freeze** to hold the table while traffic continues. Active calls in a frozen view stay unfinished in the file. Choose **Resume** to capture their final outcomes.
3. Click **Download logs**. The browser saves `turnsafe-activity-<UTC timestamp>.json` with the visible rows in table order. No rows means the button is disabled. There is no upload and `--log` is optional.

The report includes the gateway version, timestamps, request outcomes, recognized errors, attempt status and delays, history counts, input estimates, archive counts and available provider usage. Provider, profile, model and session labels are consistent within a file. It excludes original names, IDs, API keys, addresses, headers, search text, prompts, tool data, replies, reasoning content and raw errors. Review the file before sharing. Include which test you ran and what you expected.

**Export recent JSONL** below the table downloads all recently finished requests with names and model IDs, regardless of filters or Freeze. Both downloads use in-memory activity. Neither reads previous runs from disk.

### Reading History

In **Activity → Request details**, expand **History** below **Estimated cost**. When usage is unavailable, History follows the last available field. This row appears for requests processed by TurnSafe, including Combined mode. Click it or use Enter or Space. The drawer stays expanded as results arrive.

See the [collapsed row](history-collapsed.png) and [expanded report](history-folded.png) from the local test provider. The two examples use synthetic data and sample prices.

- **7 → 7 turns** means all seven stayed in their original format. A first request may show **0 → 0** because user messages do not count as model turns. Incremental requests can refer to history the gateway never sees.
- **189 → 80 turns** means 109 older turns changed format. With **Preserve text → Auto** and an 80-turn window, a typical request at 81 turns folds one, at 82 it folds two, and at 161 it folds 81. The equivalent number of windows is only a size comparison. Linked tool calls and results can move the boundary.
- **Provider turn limit** appears separately in Request details. For example, a provider can report **105 turns** while TurnSafe shows **123 → 37** locally. A provider may count different items or keep its own history. The gateway displays a number only when it recognizes a clear count in a structured `session_turn_limit_exceeded` error. Diagnostics omit the raw error message. Hard turn and request limits pass through without a retry.
- **Session requests folded** counts requests where TurnSafe converted items, once per incoming request, including those that later failed. Repeated history can appear in many requests. Retries inside the gateway do not add to the count. The detail view captures the session count at the time of processing. Older gateway versions can only show the latest available session count.
- **Items converted** includes tool results and reasoning records. A reply with tool calls can also contain multiple turns in one item. The turn count includes assistant replies and tool calls only.
- **Text parts kept exactly** checks nonempty supported reply text, tool argument strings, custom tool input strings and result text in the converted items. It ignores added labels. It cannot measure the model’s understanding, missing client history, metadata, media fidelity or encrypted reasoning. Compact mode reports detected truncation instead. These checks add counters only to request diagnostics. The optional activity log and export contain no new message contents.
- **Kept intact by TurnSafe** compares the encrypted items in the prepared history with those received from the client. **From older history** counts the ones retained within the folded portion. **Older items with a summary** counts those carrying a readable summary. **Summaries quoted as text** counts separate conversions. **Omitted by TurnSafe** counts encrypted items removed locally, including any with a readable summary.
- **Removed by provider** shows recognized removals reported in the final attempt. **Unknown** means the gateway did not see a usable report. A zero means the provider reported no removals. Neither confirms model recall. Some providers also report which turns are eligible or why items were removed. Large or encoded JSON responses can pass through without inspection. Counts, recognized categories and fallback reasons are the only new diagnostic data. No ciphertext, item IDs or reasoning summaries appear in the activity log.

Gateway token estimates describe the request body. **No context limit set** means no model context size was entered in the gateway’s pricing settings. A client can separately count its own history and summarize it before sending a request. TurnSafe cannot restore details the client has already removed.

### API routes

| Route                                          | Access and purpose                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /health` or `/healthz`                    | Running gateway version, local liveness and pause state. No provider request.                       |
| `GET /v1/models`                               | Client key. Fetch the selected provider’s model list.                                               |
| `POST /v1/responses` or `/v1/chat/completions` | Client key. Supported inference modes.                                                              |
| `POST /v1/responses/compact` | Client key. Enable Responses and the dedicated standalone compaction option. Sent once without local folding. |
| Other `/v1/*` routes                           | Enable explicitly on a provider. Additional routes skip history changes.                            |
| `GET /stats`                                   | Client key. Activity and session summaries for the selected profile and account.                    |
| `/portal`                                      | Local management app with its own unlock key. Inference credentials do not grant management access. |

The client may send a bearer token, `x-api-key` or `x-turnsafe-key`. Upstream authentication uses the provider’s configured bearer key. Communication with the local gateway is plain HTTP on loopback. Keep the management listener private. Use an SSH tunnel for your own remote access and adjust the local port in the URL if necessary.

## Storage and operations

Default folder — `~/.unified-gateway`. Override it with `GATEWAY_DATA_DIR` or `--data-dir`. Use a dedicated private directory. On POSIX, the directory requires mode `0700` and private files use `0600`.

| File             | Contents                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config.json`    | Versioned settings, saved port, providers, profiles and local keys. **Credentials are plaintext by default.** Stop the gateway and run `npm run keyring` to opt in to Linux Secret Service encryption. |
| `portal.key`     | Local administrator key. The private link carries it in a URL fragment removed on page load. The portal uses an expiring local cookie.                                                                 |
| `sessions.json`  | Bounded local counters only. Changes are batched and flushed on shutdown.                                                                                                                              |
| `usage.json` | Daily token counts and cost estimates. Batched writes flush on shutdown. |
| `fold-archive/` | [Private plaintext copies](#private-fold-archives) of quotes removed to fit the estimated input limit. No automatic expiry. |
| `activity.jsonl` | Optional redacted request log enabled by `--log`. Rotate externally.                                                                                                                                   |
| `gateway.lock`   | Exclusive writer marker. After an abnormal exit, check that its recorded PID is gone before removing a stale marker.                                                                                   |

Requests are bounded to 32 MiB each, 32 simultaneous calls overall, 12 per provider and a 256 MiB aggregate request-buffer allowance by default. Parsing, stream frames and upstream responses require additional memory. Adjust concurrency with `--max-inflight`, `--per-provider` and `--max-buffer-mib`. Separate timers cover upload, connection, response headers, idle waiting and the full request. Use `npm start -- --help` to list options.

The activity window resets on restart. [Download logs](#download-logs) before stopping. The optional `activity.jsonl` disk log and the full JSONL export include provider labels, profile names and model IDs. Keep these names free of private data.

## Migration and rollback

The application runs independently of the two earlier proxies. Keep the previous checkout and client settings until you have tested the new route. Export recent activity before stopping a running gateway.

**Trial run.** Start from a fresh checkout and point one test client at a separate port and empty private data directory. For example, on macOS or Linux, run `npm start -- --port 20571 --data-dir "$HOME/.turnsafe-trial"`. To reopen this dashboard, run `npm run portal -- --data-dir "$HOME/.turnsafe-trial"`. The terminal prints the address to use. Ports and settings belong to the selected directory. Never run two writers on one directory.

**Unified Gateway.** The default path stays `~/.unified-gateway` so existing settings, port, keys, session counters and encrypted backups carry over. Keep the same `--data-dir` or `GATEWAY_DATA_DIR` if customized. When active requests finish, stop the old process and run `npm start` in the new checkout. Refresh the dashboard. Recent activity starts empty. No client change is necessary if the URL and local key stay the same.

**TurnSafe Proxy 0.x.** The original [legacy branch](https://github.com/Lucifer-121-cmd/turnsafe-gateway/tree/legacy) and older tags remain available. The new entry point is `src/cli.mjs`. Use Node.js 24 or newer. The old port was `20128`. Use `npm start -- --port 20128` after stopping the old proxy to keep that port, or update clients to the new address. The gateway preserves provider session IDs, so a hard session or quota limit can still be returned. The optional bundle gate stays on the legacy branch.

**RelayDesk.** Preview the source file first. The second command writes the new registry and must run while TurnSafe Gateway is stopped.

```sh
npm run import -- /path/to/relaydesk/config.json
npm run import -- /path/to/relaydesk/config.json --apply
```

Imported providers get RelayDesk profiles and pinned keys. The importer keeps revoked keys revoked, enables existing extra-route compatibility and reports duplicate providers or colliding keys. It leaves the old files untouched. Old retry and session settings are excluded. Imported profiles use a finite three-attempt default. Choose an active profile separately for following keys.

**TurnSafe environment profile.** To expose a read-only environment connection, supply `TURNSAFE_API_KEY`, `TURNSAFE_UPSTREAM_API_KEY` and `TURNSAFE_UPSTREAM` in the launch environment and run `npm start -- --turnsafe-env`. The legacy upstream key alias `XINGCHI_API_KEY` is accepted. The API root must be explicit and the local key must contain at least 24 printable, non-space ASCII characters. The environment connection honors `TURNSAFE_KEEP_TURNS` and `TURNSAFE_FOLD_STYLE`. It never writes those credentials to the new registry. For an editable connection, add a managed provider in the dashboard instead. Legacy session state and the optional third-party bundle gate remain separate.

Set `TURNSAFE_FOLD_STYLE=standalone` for the trial window on the environment profile. To switch back, set `TURNSAFE_FOLD_STYLE=lossless` for Preserve text or `TURNSAFE_FOLD_STYLE=compact` for Compact before restarting. In Preserve text, `TURNSAFE_REASONING_POLICY` accepts `auto`, `stable` and `summaries`. The optional `TURNSAFE_COMPACT_THRESHOLD` defaults to 0. Set `TURNSAFE_NATIVE_COMPACT=1` to allow client requests to the standalone compaction endpoint.

**Rollback.** Stop the trial, restore the previous client URL and key, and start the original service if needed. Version 1.3.0 reads the new saved profile as **Preserve text**. Editing that profile in 1.3.0 clears its Standalone selection, so select it again when returning to the trial. For an environment profile, unset `TURNSAFE_FOLD_STYLE=standalone` or switch to `lossless` before starting 1.3.0.

Versions before 1.3.1-rc.2 do not enforce this input limit. Editing a profile in an older version can clear its saved override. Check the limit again after a downgrade. Existing archives stay on disk.

## Verify

```sh
npm run check
npm test
npm run verify:budget
npm run verify:offline
npm run verify
npm run verify:load
```

The first four commands need only Node.js. The tests use fake credentials, disposable data and an in-memory HTTP transport. `npm run verify:budget` includes an oversized request and checks the exact retained text, linked pairs, private archive, warning and refusal paths. `npm run verify:offline` checks identical delivery and archive deduplication directly and through a simulated intermediary. `npm run verify` repeats the launch and intermediary checks over loopback sockets and runs the full TCP test suite. It never invokes a real provider or edits CC Switch.

`npm run verify:load` runs an HTTPS loopback test with a temporary certificate created by OpenSSL. It sends 288 synthetic inference requests in batches of eight, split equally between Auto and Standalone TurnSafe profiles. It makes no live model calls. See [verification results](../VERIFICATION.md) for the test scope and limits.

Optional UI checks run with an existing local installation of the named tool. Set `JSDOM_PATH` to a jsdom package directory and run `npm run verify:dom`. For actual Chromium, set `PLAYWRIGHT_PATH` to a Playwright package directory and optionally `CHROMIUM_PATH` to a browser executable, then run `npm run verify:browser`. Set `GATEWAY_SCREENSHOTS` to a private output directory to capture the test pages. The gateway itself needs none of these packages.

## Reliability, usage and credential protection

- **Passive provider health** uses completed gateway requests only. It does not periodically call a provider or spend tokens. The default circuit opens after five recent transport/5xx failures in one minute and cools down for 30 seconds. One normal client call becomes the half-open recovery probe. Provider settings allow thresholds of 1–30 failures and cooldowns of 5–900 seconds. Other clients receive HTTP 503 with `Retry-After` while the circuit is open. Authentication, validation and quota responses do not trip the transport circuit. Health is per provider account revision and in-memory only.
- **Latency** records request times from actual gateway traffic. The dashboard shows p50/p95 samples by provider alongside first-response timings. This is not an external availability probe. Counts reset on restart.
- **Pricing** is optional and user-supplied. Add an exact model ID, dollars per million input tokens, dollars per million output tokens and an optional context limit in **Providers → Edit → Pricing and context**. Catalog discovery does not verify model prices or context sizes.
- **Usage** shows provider-reported token counts when available. Fallback estimates use UTF-8 bytes divided by four and are approximate. This is not a tokenizer. Multimodal, cached, tool, thinking or provider-specific billing may differ. Missing data is labelled estimated or unpriced. Failed calls can be billable even when usage was not returned.
- **Daily profile caps are estimates.** Before an inference call, the gateway reserves estimated input and output at the saved rates across the allowed attempts. A smaller explicit output limit reduces the reservation. If a model is unpriced and a cap is active, the gateway rejects the call locally until you set prices or remove the cap. Reported usage is reconciled afterward. Actual usage may exceed the reservation. Requests to explicitly enabled pass-through endpoints are not included in these model-level estimates.
- **Concurrency** is bounded globally, per provider and optionally per profile. A profile concurrency setting of zero uses its per-provider limit.

The private `usage.json` contains only date, provider/profile identifiers, account revision, model ID, token counts, price status and estimated dollars. It never stores prompt text, request bodies, secrets or raw conversation identifiers. It is bounded and retains recent totals for up to 90 days.

### Protecting credentials

By default, upstream and client keys are stored as plaintext in the mode-0600 `config.json` under the mode-0700 data directory. Linux users who have an unlocked Secret Service and the `secret-tool` utility can opt in by stopping the gateway and running `npm run keyring`. The command verifies a new keyring item, encrypts the registry, then removes `portal.key`. The next launch prints a new private dashboard link. Startup and management commands require the keyring to be unlocked. If it is unavailable, the gateway fails closed without making a plaintext fallback.

Keyring protection helps if a data file is copied without the user session. It does not protect an active, compromised account or gateway process. Anyone who can access both the file and the unlocked keyring can decrypt it. Setup is explicit and does not run automatically.

### Backup and restore

Backups use AES-256-GCM with a passphrase-derived key. Enter a long, unique passphrase at the hidden terminal prompt or use a separately protected mode-0600 passphrase file. Store the encrypted backup and passphrase separately. A lost passphrase cannot be recovered.

`npm run backup -- FILE` writes a new encrypted file and refuses to overwrite one. `npm run restore -- FILE` verifies and previews the provider, profile, key and port changes. Only after the gateway is stopped, `npm run restore -- FILE --apply` applies them and writes a rollback backup using the same passphrase. Restore keeps the destination’s current keyring/plaintext policy. It may reactivate old keys. Session history, usage totals, activity logs and portal login sessions are not restored.

#### Commands

```sh
npm run backup -- /safe/place/gateway.ugbackup
npm run restore -- /safe/place/gateway.ugbackup # preview
npm run restore -- /safe/place/gateway.ugbackup --apply # after stopping
```
