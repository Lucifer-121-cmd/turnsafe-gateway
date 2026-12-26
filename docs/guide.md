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

**History.** TurnSafe uses a local budget of 80 native turns by default. It counts assistant messages and tool calls, keeps a recent native tail and preserves linked call/result groups. The final count can exceed a small target when a group must stay intact. Older supported content is labeled and represented as user-role history. This changes attribution and may affect model behavior. Instructions encountered in quoted content remain untrusted. System and developer messages retain their order.

- **Preserve text** keeps long string replies, text parts, tool arguments, results and supported references. It does not guarantee byte-for-byte equivalence, a smaller token count or full media fidelity. Opaque reasoning, inline files without a usable reference and unsupported audio can have omission markers.
- **Compact** truncates older material and may discard information. On a structured `context_length_exceeded` error, it can try a smaller compact representation within the same budget, only when the payload shrinks and no idempotency key is present.
- The gateway leaves provider session identifiers intact. It passes through hard session, quota and authorization errors. Incremental requests with `previous_response_id` or `conversation` keep their original history. No proxy can reconstruct content already omitted by a client.
- Local session counters use fingerprints scoped by provider, account revision, profile and local key ID. Without a conversation ID, the first available user message is a best-effort grouping hint. Similar openings can share a row. These counters are local observations, independent of provider billing.

### Encrypted reasoning in Responses

For **TurnSafe** and **Combined**, open **Profiles → Edit → Older history → Preserve text**. Choose how to handle reasoning supplied by the client. The [profile preview](reasoning-settings.png) uses example settings.

| Policy | Behavior with an 80-turn window |
| --- | --- |
| **Auto** (default) | Keep encrypted reasoning items in their original positions, including their IDs and summaries. Quote only the older replies, tool activity and other eligible items. Usually 80 recent turns stay unchanged. |
| **Stable** | Keep the same encrypted items. Move the fold boundary less often. For example, at 81 through 88 simple turns the same eight older turns are quoted and 73 through 80 stay unchanged. At 89, the first 16 are quoted. This helps keep earlier inputs consistent as a conversation grows. |
| **Summaries** | Use the previous behavior for incompatible providers. In older history, quote any readable summary or mark its absence. Keep recent encrypted items intact. |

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

### Reasoning effort

Open **Activity → Request details → Reasoning** on a Responses or Chat Completions request. The section appears above Timeline in all three modes. **Requested effort** is the level the gateway received from the client or intermediary. **Provider-reported effort** is the level the upstream response returned. These settings cannot establish how much computation a model performed.

- **Matched** means both levels are present and equal. **Mismatch** means they differ. Check the client, any intermediary, and provider settings before drawing conclusions.
- **Unverified** means the gateway lacks a recognized level on one or both sides. **Pending** means the request is still active. A provider can report token counts without returning an effort level.
- **Reasoning share** divides reasoning tokens by total output tokens in the same provider usage report. For example, 280 out of 342 is 81.9%. A dash means a usable ratio is unavailable. Zero is shown only when reported. Large or encoded JSON may pass through without inspection.

After retries this section describes the latest attempt. Usage and cost above it can cover multiple attempts. The gateway never adds reasoning tokens to the output total a second time. It leaves request settings and streaming options unchanged. A provider may omit usage when streaming.

Activity, its export, the optional log and scoped statistics can include recognized effort labels and counts. No reasoning text or encrypted contents are recorded in this section. **History → Encrypted reasoning** separately tracks the handling of older conversation items.

### Reading History

In **Activity → Request details**, expand **History** below **Estimated cost**. When usage is unavailable, History follows the last available field. This row appears for requests processed by TurnSafe, including Combined mode. Click it or use Enter or Space. The drawer stays expanded as results arrive.

See the [collapsed row](history-collapsed.png) and [expanded report](history-folded.png) from the local test provider. The two examples use synthetic data and sample prices.

- **7 → 7 turns** means all seven stayed in their original format. A first request may show **0 → 0** because user messages do not count as model turns. Incremental requests can refer to history the gateway never sees.
- **189 → 80 turns** means 109 older turns changed format. TurnSafe checks each incoming history independently. With an 80-turn window, a typical request at 81 turns folds one, at 82 it folds two, and at 161 it folds 81. The equivalent number of windows is only a size comparison. Linked tool calls and results can move the boundary.
- **Session requests folded** counts requests where TurnSafe converted items, once per incoming request, including those that later failed. Repeated history can appear in many requests. Retries inside the gateway do not add to the count. The detail view captures the session count at the time of processing. Older gateway versions can only show the latest available session count.
- **Items converted** includes tool results and reasoning records. A reply with tool calls can also contain multiple turns in one item. The turn count includes assistant replies and tool calls only.
- **Text parts kept exactly** checks nonempty supported reply text, tool argument strings, custom tool input strings and result text in the converted items. It ignores added labels. It cannot measure the model’s understanding, missing client history, metadata, media fidelity or encrypted reasoning. Compact mode reports detected truncation instead. These checks add counters only to request diagnostics. The optional activity log and export contain no new message contents.
- **Kept intact by TurnSafe** compares the encrypted items in the prepared history with those received from the client. **From older history** counts the ones retained within the folded portion. **Older items with a summary** counts those carrying a readable summary. **Summaries quoted as text** counts separate conversions. **Omitted by TurnSafe** counts encrypted items removed locally, including any with a readable summary.
- **Removed by provider** shows recognized removals reported in the final attempt. **Unknown** means the gateway did not see a usable report. A zero means the provider reported no removals. Neither confirms model recall. Some providers also report which turns are eligible or why items were removed. Large or encoded JSON responses can pass through without inspection. Counts, recognized categories and fallback reasons are the only new diagnostic data. No ciphertext, item IDs or reasoning summaries appear in the activity log.

Gateway token estimates describe the request body. **No context limit set** means no model context size was entered in the gateway’s pricing settings. A client can separately count its own history and summarize it before sending a request. TurnSafe cannot restore details the client has already removed.

### API routes

| Route                                          | Access and purpose                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /health` or `/healthz`                    | Local liveness and pause state. No provider request.                                                |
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
| `activity.jsonl` | Optional redacted request log enabled by `--log`. Rotate externally.                                                                                                                                   |
| `gateway.lock`   | Exclusive writer marker. After an abnormal exit, check that its recorded PID is gone before removing a stale marker.                                                                                   |

Requests are bounded to 32 MiB each, 32 simultaneous calls overall, 12 per provider and a 256 MiB aggregate request-buffer allowance by default. Parsing, stream frames and upstream responses require additional memory. Adjust concurrency with `--max-inflight`, `--per-provider` and `--max-buffer-mib`. Separate timers cover upload, connection, response headers, idle waiting and the full request. Use `npm start -- --help` to list options.

The activity window keeps 250 finished calls in memory and resets on restart. The export contains that full window. Logs omit prompts, raw session IDs, headers, query strings and upstream error bodies. Provider labels, profile names and model IDs are visible. Keep them free of private data.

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

For the environment profile, `TURNSAFE_REASONING_POLICY` accepts `auto`, `stable` and `summaries`. The optional `TURNSAFE_COMPACT_THRESHOLD` defaults to 0. Set `TURNSAFE_NATIVE_COMPACT=1` to allow client requests to the standalone compaction endpoint.

**Rollback.** Stop TurnSafe Gateway, restore the previous client URL and key, and start the original service if needed. No import operation changes an original repository, provider file or client configuration.

## Verify

```sh
npm run check
npm test
npm run verify:offline
npm run verify
npm run verify:load
```

The first three commands need only Node.js. The tests use fake credentials, disposable data and an in-memory HTTP transport. `npm run verify` exercises real loopback sockets, a direct request, a simulated intermediary, two launches and the full TCP test suite. It never invokes a real provider or edits CC Switch.

`npm run verify:load` runs a bounded HTTPS loopback test with a temporary certificate created by OpenSSL. It sends 288 synthetic inference requests in batches of eight to a local fixture. It makes no live model calls. See [verification results](../VERIFICATION.md) for the test scope and limits.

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
