# TurnSafe Gateway verification

## 2.0.0-rc.4 - Saved limits and reasoning presets

Checked on Linux with Node.js 24.18.0 on December 29, 2026. Dashboard, Codex and provider tests use disposable homes and local mock providers.

| Check | Observed result |
| --- | --- |
| Full suite | 600 tests passed offline. |
| Browser | Chromium verified Max, Ultra, Persistent, saved limits, presets, reload, discard, mobile layout and existing V2 flows. |
| Installed Codex | Max reached the mock as max, Ultra resolved to xhigh with spawning off, and Persistent reached the mock with a hosted clock and 24h deadline with spawning off. |
| Saved request limits | Dashboard changes survived restart. Active uploads retained their original limits while new requests used the new settings. |

## 2.0.0-rc.3 · Large uploads and Codex model settings

Checked on Linux with Node.js 24.18.0 on December 29, 2026. These checks use local mock providers, synthetic histories and disposable client homes. No production chat was replayed. The tests establish local behavior. Providers can still impose their own request and token limits.

| Check | Observed result |
| --- | --- |
| `npm run check`, `npm test` and `npm run verify` | Syntax passed. All 513 tests passed offline and again with loopback TCP enabled, with zero skips. Some suites always use in-memory transport. |
| `npm run verify:large-resume` | Codex CLI 0.180.0 resumed a synthetic 148-turn conversation from a temporary home. A 48,587,695-byte upload reached the mock on the first attempt. The gateway kept 76 native turns, the oldest quoted reply and all 148 synthetic opaque items. The local token limit was off and there were zero evictions. With the old 32 MiB ceiling restored for comparison, Codex received HTTP 413 before any upstream attempt. |
| [Request size tests](test/gateway.test.mjs) | Checked declared and chunked uploads, manual and pooled routes, the 85% warning, the exact byte boundary and four distinct 413 sources in Activity and downloads. Separate local HTTP trials passed at 45 MiB in Combined and 96 MiB in pooled TurnSafe mode. |
| `npm run verify:offline` and `npm run verify:budget` | 79 focused budget tests passed. With the cap enabled, the oversized fixture went from 338,908 to 228,316 estimated input tokens and all 66 saved items were recovered exactly. |
| `npm run verify:standalone` and `npm run verify:load` | All 486 Standalone HTTP bodies matched the trusted legacy version at the 80- and 60-turn settings. Eight clients completed 288 local HTTPS deliveries including 72 retries. |
| `npm run verify:dom` and `npm run verify:browser` | Verified model discovery, selection, aliases, manual entry for an unsupported catalog, saved credentials, validation, editing and applying 500,000 / 475,000 token settings. Cancel left the file unchanged and Undo restored the original bytes. |
| [Codex setup tests](test/v2-codex.test.mjs) | Checked the 1,000,000 / 950,000 defaults, active and pinned routes, mixed pools, missing models, profile conflicts, stale previews and preservation of unrelated TOML. |
| `npm run verify:clients`, `npm run verify:codex-resume` and `npm run verify:client-history` | Native and translated streaming passed with Codex CLI 0.180.0 and Claude Code 2.1.193. A separate 120-image-read run produced 121 requests and 40 folds. The existing chat retained its old tool declaration. No subagent was spawned. |

[Diagnosing HTTP 413](docs/guide.md#request-size-and-http-413) · [Model settings and Apply](docs/guide.md#apply-to-codex)

## 2.0.0-rc.2 · Codex integration

Checked on Linux with Node.js 24.18.0 and isolated test homes on December 29, 2026. All upstreams were local fixtures. The operator’s running gateway and real client settings were left in place.

| Check | Observed result |
| --- | --- |
| `npm run check`, `npm test`, `npm run verify` | Syntax checks and all 503 tests passed both offline and with loopback TCP enabled. Individual suites can still choose an in-memory transport. |
| `npm run verify:offline` and loopback smoke | Port selection, restart, onboarding, retry and folding passed. The oversized request went from 338,908 to 228,316 estimated tokens. All 66 saved items were recovered exactly. |
| `npm run verify:dom` and `npm run verify:browser` | Desktop and mobile passed. Chromium verified profile changes, preview, cancellation, confirmation, backup, idempotent Apply, Undo and key masking. |
| `npm run verify:clients` | Codex CLI 0.180.0 used the file written by Apply, with no client key supplied via the environment. Native and translated streaming passed for Codex and Claude Code 2.1.193. |
| `npm run verify:codex-resume` | Codex resumed the same synthetic `custom` chat by ID through the new endpoint. Its previous reply was present. New chats advertised no spawn tool at zero and advertised the tool at one. No subagent was launched. |
| `npm run verify:client-history` | Using the generated settings, 120 image reads completed in 121 requests. There were 40 folded requests, with 50 quoted pairs and 70 native pairs in the final request. |

**Resume limitation.** In the CLI fixture, the previously created conversation still sent its earlier spawn tool declaration after applying zero. This test checks the declaration and does not invoke the tool. For providers that forbid subagents, restart Codex and start a new chat after applying zero. Existing session data, desktop-specific behavior, provider restrictions and alternate Codex versions can differ. [Setup and recovery](docs/guide.md#apply-to-codex) · [Regression tests](test/v2-codex.test.mjs)

## 2.0.0-rc.1 · Local release candidate

Checked on Linux with Node.js 24.18.0 on December 28, 2026. The gateway ran against disposable local providers with synthetic credentials. The installed CLI checks used isolated settings. No production chat, upstream account or running CC Switch instance was used as a test target.

| Check | Observed result |
| --- | --- |
| `npm run check` and `npm test` | Syntax passed. All 493 tests passed, with no skips. |
| `npm run verify:budget` | 78 focused checks passed. These are included in the full suite. |
| `npm run verify:offline` | Occupied port, restart, onboarding, retry, direct and intermediary requests, and exact archive content passed in memory. |
| `npm run verify` | Real loopback TCP startup and delivery checks passed. The full 493-test suite passed again with TCP enabled. Tests that explicitly isolate their transport still ran in memory. |
| `npm run verify:load` | 288 HTTPS deliveries with eight concurrent clients, 72 retries, 288 folded requests and zero outstanding calls. Half used Preserve text with Auto, half used Standalone TurnSafe. Requires OpenSSL. |
| `npm run verify:standalone -- /path/to/trusted-standalone` | Both TurnSafe and Combined in Standalone mode matched all 486 expected HTTP bodies across the 80-turn and 60-turn settings. This command loads code from the supplied directory. |
| `npm run verify:dom` and `npm run verify:browser` | The DOM and Chromium checks passed, including provider edits, routing, activation, pinned keys, history details, keyboard controls, filtering and both anonymized export formats. See [optional test dependencies](docs/guide.md#verify). |

### Installed client checks

The [direct-client fixture](scripts/clients.mjs) launches installed CLIs in a temporary project and checks the generated mock reply, endpoint, local authentication, model mapping and provider usage. It uses ephemeral Codex sessions and bare, non-persistent Claude Code calls. The installed client versions and local capabilities matter. The gateway itself does not require these clients.

| Client | Native upstream | Translated upstream |
| --- | --- | --- |
| Codex CLI 0.180.0 | Responses | Chat Completions |
| Claude Code 2.1.193 | Messages | Responses |

Run `npm run verify:clients` for both clients or append `-- codex` or `-- claude` for just one. Each client exercises its matching provider, a fixed translated protocol and Native conversion to a single OpenAI endpoint. The single-endpoint Codex check leaves the client's search setting at its default. The tests use a generated local key and synthetic usage of 27 input and 6 output tokens per reply.

**Long tool history.** Run `npm run verify:client-history` with a Codex CLI that supports `view_image`. A local mock requests the same tiny generated image 120 times in a single conversation. The client sent 121 requests, with no retries or errors. Windowed folding at 80 with retention of 56 applied on 40 requests. Every step retained the images and matched call/result pairs. At the final step, 50 tool pairs were quoted and 70 stayed native. The local input cap was off for this run. Separate [history tests](test/v2-windowed-gateway.test.mjs) exercise the cap, encrypted records, cache reuse, restarts and edited prefixes.

### Oversized requests and standalone behavior

| Synthetic fixture | Before → after, estimated tokens | Archived records recovered exactly |
| --- | --- | --- |
| Direct and simulated intermediary | 338,908 → 228,316 | 66, one deduplicated manifest |
| Standalone comparison at 80 | 341,951 → 227,666 | 68 |
| Standalone comparison at 60 | 340,631 → 229,709 | 66 |

The local cap was explicitly set to 230,000 for these cases. It starts off for new managed profiles. Both standalone comparisons also rejected oversized protected input locally. The [wire-format tests](test/v2-wire-budget.test.mjs) check the post-translation estimate, signed native blocks, complete tool groups and archive fidelity. A [fallback test](test/v2-relay-review.test.mjs) checks another model ID against the same cap. Restoring archived text in a test does not automatically put that text back in the conversation.

The 486 comparisons cover 228 requests at 80 and 258 at 60 across the two gateway modes. They compare the initial HTTP bodies for these fixtures. Other modes deliberately use different boundaries. V2 preserves supplied session identifiers, respects provider refusals, and cannot restore data already removed by a client. Actual provider tokenization, access policy, model recall, live compaction, third-party service behavior and installed CC Switch routing still require separate validation. The following sections describe historical V1 checks and defaults.

## 1.3.1-rc.4 · Activity downloads

On Linux with Node.js 24.18.0, all 218 gateway tests passed in memory and again over loopback TCP. The 49 focused budget tests are included in that count. The local HTTPS test delivered 288 requests across eight clients with 72 retries. The DOM and Chromium checks passed. These checks use synthetic conversations and a simulated provider.

The [browser check](scripts/browser.mjs) downloads and parses the actual file from the dashboard using isolated local traffic. It checks an active call, an empty result, a filtered 105-turn refusal, a 503 followed by success, a frozen table, an archive save and a local 413 with zero attempts. It also downloads on a 375-pixel viewport and checks that fixture credentials, names, content, tool data and raw error text stay out of the report. The [unit tests](test/activity-log.test.mjs) check the field list, aliases and the distinction between a reported zero and a missing value.

### Standalone proxy patch

The [0.1.1-rc.3 patch](patches/turnsafe-proxy-0.1.1-rc.3.patch) is for the standalone service. It leaves the gateway and the original `legacy` branch separate. From a full Git checkout of this repository, use a new empty folder and the exact source revision below. The resulting 37 files were compared with the tested standalone package.

```sh
mkdir ../turnsafe-standalone-trial
git archive c9435c3553404306c12cbf24486d61e318dad6e6 | tar -x -C ../turnsafe-standalone-trial
git -C ../turnsafe-standalone-trial apply --no-index --check < patches/turnsafe-proxy-0.1.1-rc.3.patch
git -C ../turnsafe-standalone-trial apply --no-index < patches/turnsafe-proxy-0.1.1-rc.3.patch
npm --prefix ../turnsafe-standalone-trial test
npm --prefix ../turnsafe-standalone-trial run verify:local
```

## 1.3.1-rc.3 · Local results

Use a **TurnSafe** or **Combined** profile with **Older history → Standalone TurnSafe**, **80** turns, provider compaction threshold **0** and **230000** maximum input tokens to reproduce these results. The profile must be the one used by the client key. Saved settings are unchanged on upgrade. RelayDesk alone skips both checks.

### Standalone comparison

I compared the 26 source files of the working standalone 0.1.0 with its ZIP and Git revision `c9435c3`. All matched. The [comparison script](scripts/verify-standalone.mjs) uses temporary directories and a local HTTP server to record the request bodies after the proxies have prepared them. The gateway reloads saved profiles before the first request. No live keys, chats, CC Switch installation or paid provider were used. These checks establish local request behavior. They cannot establish whether a specific provider will accept a resumed chat.

| History | Original standalone | Gateway with Standalone selected | Patched standalone 0.1.1-rc.3 |
| --- | --- | --- | --- |
| New chat or 120 user messages only | 0 native replies or calls | Same | Same |
| 80 simple replies | Unchanged | Same | Same |
| 81 simple replies | 80 native, one quoted | Same | Same |
| 105 calls with a reused ID after completion | 80 native calls | Same | Same |
| 120 replies, each with a reasoning item | 40 native replies and 40 native reasoning items | Same | Same |
| Three resumed histories with 123, 146 and 207 replies or calls | 37, 31 and 32 native replies or calls, respectively | Same | Same |

The exact comparison set covered 243 cases at settings of 80 and 60, including streams, ordinary replies, tool loops, readable summaries and encrypted reasoning with empty summaries. Each of the three targets matched the reference on all 243, giving **729 identical HTTP request bodies**. The targets were TurnSafe, Combined and the patched standalone. These counts describe full-history requests. The 123, 146 and 207 examples depend on the order of reasoning items and calls.

Other cases were checked separately because the output can legitimately differ. Updated folds preserve long plain strings, use matching output IDs, protect structured state, keep at least four recent replies or calls during folding and keep linked tool calls together. In a separate seeded comparison, all 800 Responses histories had the same fold boundary and counts. Of those, 522 had identical JSON. In 200 parallel-call cases, 106 original results had unmatched calls or outputs. The gateway had zero. A protected or indivisible group can leave more native turns than the target.

The gateway preserves provider session identifiers and forwards hard session-limit errors once. The standalone has distinct session and retry handling. With `previous_response_id` or `conversation`, the gateway size-checks the submitted data and leaves the incremental history unchanged. Neither the comparison nor the proxy can see unsubmitted provider history or restore material removed by a client.

### Checking 230,000 per request

| Synthetic case | Before eviction | Final estimate | o200k_base | cl100k_base | Saved locally |
| --- | ---: | ---: | ---: | ---: | ---: |
| HTTP comparison at 80 | 341,951 | 227,668 | 218,322 | 218,041 | 34 pairs |
| HTTP comparison at 60 | 340,631 | 229,711 | 221,087 | 220,823 | 33 pairs |
| [Tool history unit test](test/input-budget.test.cjs) | 338,770 | 227,190 | 220,128 | 220,192 | 33 pairs |

For each HTTP row, the three targets sent identical bytes. Restoring the omitted items from disk reproduced the original standalone folded body byte for byte. Keeping one more complete pair would have exceeded the estimate. A separate direct and intermediary test went from 338,908 to 228,318 and reused one archive manifest. Each build also passed 2,227 budget checks over 250 seeded histories. The [test](test/input-budget.test.cjs) independently enumerates every allowed prefix and checks that the planner removes the smallest one that fits.

The near-limit warning began at 195,500. On both Responses and Chat Completions, a protected request estimated at exactly 230,000 passed. One estimated at 230,001 returned 413 before any upstream request. An unavailable archive returned 507 before sending. Omitted quotes are private plaintext on disk with no automatic reinjection or expiry. The saved data reconstructs the folded representation, including omission markers. Opaque reasoning omitted during folding cannot be recovered from that archive.

Independent offline counts above use `gpt-tokenizer` 3.4.0 on serialized JSON. The gateway bundles a small [word table](src/word-ranks.json) derived from the first 8,192 ranks of each encoding. It also reserves framing overhead and charges for the rest of the JSON. The ceiling applies to the local estimate. Real tokenization, hidden context and media accounting can differ. Conservative estimates can archive early. For example, a prose sample estimated at 229,984 measured 151,570 with both tokenizers. A mixed Chinese and English sample estimated at 229,961 measured 64,964 and 88,638.

### Repeat locally

| Check on Linux | Result |
| --- | --- |
| Gateway on Node 24.18.0 | 214 tests passed in memory and again on loopback TCP. The 49 focused budget tests are included. |
| Standalone on Node 20.20.2 and 24.18.0 | 135 tests passed on each version including 57 focused budget tests. The original 0.1.0 baseline passed its own 76 tests on Node 24. |
| Original standalone probes | Both passed with local simulated responses on Node 20 and 24. A 60-turn streaming rejection exercised a retry. The keep-zero fixture sent four native turns immediately. |
| Browser and DOM | Chromium and DOM checks passed, including profile edits, warnings, local refusal and small screens. |
| Local HTTPS load | Eight clients delivered all 288 requests, including 72 retries with no outstanding calls. |
| Migration | Disposable 1.3.0 data reopened in both directions with plaintext and a simulated keyring. Older edits can clear the new fields. |

Run these in the gateway directory on Node.js 24. The two source directories passed to `verify:standalone` must be trusted because the test loads their proxy modules. The second directory is optional. For independent counts, append the path to an unpacked `gpt-tokenizer` 3.4.0 package as the third argument.

```sh
npm run check
npm test
npm run verify:budget
npm run verify:offline
npm run verify
npm run verify:load
npm run verify:standalone -- /path/to/original-turnsafe /path/to/turnsafe-proxy-0.1.1-rc.3
```

In the patched standalone directory, run `npm run check`, `npm test`, `npm run verify:budget` and `npm run verify:local`. The last command runs the original turn-limit and fidelity probes against a loopback simulator. Calling the original probes directly can contact a real provider.

## 1.3.1-rc.2 · Estimated input limit

Tested with synthetic histories, disposable local data and simulated providers on Linux with Node.js 24.18.0. No live provider, installed CC Switch client or existing conversation was used. The tests validate the submitted data and local safeguards. They cannot establish provider acceptance or model recall.

| Check | Result |
| --- | --- |
| Gateway | 208 tests passed in memory and over loopback TCP. No skips. |
| `npm run verify:budget` | 43 focused checks including both APIs, threshold boundaries, warning and refusal paths, private storage, retries and usage reporting. |
| Oversized history | 341,141 estimated tokens after folding. Removing the 33 oldest linked pairs left 228,805 including the notice. Every retained item matched its prior representation. |
| Direct and intermediary | A separate 341,602-token estimate became 226,914. Both routes delivered identical bytes. Recovered 68 omitted quotes in order from one shared manifest. |
| Local failures | Protected prompt or schema overflow returned 413. Archive failure returned 507. The initial failures produced no upstream attempts. |
| Browser and DOM | Chromium saved, reopened and cleared the profile limit, showed actual input and an 85% warning, and showed a local 413. Viewport checks included 320 and 375 pixels. |
| HTTPS load | 288 of 288 deliveries from eight concurrent clients, with 72 retries and no outstanding calls. |
| Upgrade and rollback | Disposable 1.3.0 settings, session counters and registry backups were checked with plain storage and an in-memory keyring. An old profile edit can clear newer settings. |

### How the request is assembled

`src/relay.mjs` reads a bounded request and hands a TurnSafe or Combined inference to `src/history.mjs`. The latter asks `src/session-adapter.cjs` to mark its own folded messages and keep linked groups together. After any optional compaction setting, `src/input-budget.cjs` estimates the assembled body, fits eligible quotes and rechecks the final serialization. `src/fold-archive.cjs` saves the removed groups before the relay opens the provider connection. `src/stream.mjs` and `src/usage.mjs` extract supported usage fields and `src/activity.mjs` records the numeric comparison. RelayDesk alone keeps the original request bytes.

### Offline calibration

For a separate local check, `gpt-tokenizer` 3.4.0 counted the same serialized JSON with two encodings. This package is absent from the runtime and test dependencies.

| Synthetic request | Gateway estimate | o200k_base | cl100k_base |
| --- | ---: | ---: | ---: |
| Folded tool history | 341,141 | 328,443 | 328,541 |
| After 33 complete pairs left the request | 228,805 | 220,128 | 220,192 |
| Research prose | 230,000 | 118,615 | 118,615 |
| Mixed Chinese and English | 227,205 | 61,415 | 83,815 |

The heuristic can remove history substantially earlier than these encodings would require. Unusual data can also lead to underestimates. These are local JSON counts. Provider framing, media, hidden prompts and server-held context may change the actual usage. Compare [Activity and the configured cap](docs/guide.md#input-token-limit) on your own route.

## 1.3.1-rc.1 · Local trial

Tested on Linux with Node.js 24.18.0. All conversations, accounts and provider responses were synthetic. CC Switch was represented by a local HTTP forwarder. No live provider was contacted. Only a trial on the actual route can establish whether the provider accepts a particular resumed conversation.

| Check | Observed result |
| --- | --- |
| Syntax and offline launch | Passed. A saved Standalone profile survived restart. The first long request produced the same bytes directly and through the forwarder. |
| In-memory and TCP suites | 163 tests passed in each run, with zero skips. |
| HTTPS load | 288 of 288 deliveries across eight concurrent clients. Each of two pinned profiles handled 144 requests and 36 identical retries. No calls remained active. |
| DOM and Chromium | Both passed. The browser saved and reopened Standalone, restored the prior policy, inspected the 120 → 40 example and showed a separate 105-turn notice. Layout checks covered widths from 320 to 1600 pixels. |
| Upgrade and rollback | Disposable 1.3.0 profiles and backups reopened in both directions. Tested plain storage and an in-memory keyring substitute. See the [rollback caveats](docs/guide.md#migration-and-rollback). |

### Comparing the two history windows

The [regression fixtures](test/standalone.test.mjs) include two constructed histories where the local standalone adapter and this build agreed on both the recent window and the number of converted items. These counts depend on item order. They are examples, never fixed targets.

| Input turns | Preserve text with Auto | Standalone TurnSafe | Reasoning items in the Standalone window | Items converted by Standalone |
| ---: | ---: | ---: | ---: | ---: |
| 123 | 80 | 37 | 43 | 252 |
| 146 | 80 | 31 | 49 | 337 |

In a separate comparison against the original standalone adapter, all 800 seeded Responses histories agreed on fold boundaries and counts. For 400 histories with compatible text arrays and summaries the serialized request was identical. The gateway also preserves linked parallel calls, long reply strings, compaction records and a minimum recent history. These protections can produce intentional differences from the old proxy.

In another synthetic example, Auto kept all 314 encrypted items when its 207-turn input was reduced to 80 or 60 turns. The Standalone setting shares space with reasoning and quotes only supplied summaries in the folded portion. Both retain the original conversation in the client. These local measurements cannot establish how a provider counts its own turns.

The hard-limit checks cover structured JSON, event streams, compressed errors and HTTP 429. The gateway forwards recognized hard limits once. A number in ordinary model output never becomes a reported limit. The tests also check that the activity feed excludes raw provider error text, message content and encrypted data.

## 1.3.0 · Original release

The following checks ran on Linux with Node.js 24.18.0 using disposable configuration and synthetic providers. No real provider keys or private conversation logs are needed.

| Check | Observed result |
| --- | --- |
| `npm run check` | Syntax passed for the server, dashboard, scripts and tests. |
| `npm test` | 138 regressions passed using an in-memory HTTP transport. |
| `npm run verify:offline` | Verified the busy-port prompt, saved restart, onboarding, a direct request, a forwarding client and a bounded retry. |
| `npm run verify` | Verified loopback binding and restart, then ran the same 138 regressions over TCP. All passed. |
| `npm run verify:load` | 288 of 288 requests delivered with eight concurrent clients. 72 simulated failures led to 360 total attempts. All 288 histories were folded. No requests remained in flight. |
| `npm run verify:dom` | Checked provider and key edits, activation, feed recovery, pause, resume, activity and dashboard locking. |
| `npm run verify:browser` | Chromium checked onboarding, profile changes, encrypted reasoning policies, provider compaction, keyboard focus and mobile navigation. Tested layout widths from 320 to 1600 pixels. |

### What the 1.3.0 tests measured

- The local HTTPS fixture checks request content on every attempt, including one older and one recent encrypted reasoning item. A transport retry must preserve the prepared bytes.
- The dashboard example with 189 turns keeps 80 recent turns unchanged, folds 109 and retains all 156 synthetic encrypted items in Auto mode. The test checks 317 supported text parts. It also checks that the provider's unreported removal count displays as unknown.
- A separate migration check created disposable settings and a backup with the previous Unified Gateway build. The renamed build reopened its saved port, Combined profile, client and provider keys, portal and encrypted registry. The previous build also restored a new backup. The keyring check used an in-memory Secret Service substitute.

These results show local behavior. The intermediate client simulates compatible HTTP forwarding. No live CC Switch instance or external model provider is required. Provider acceptance, reasoning reuse, model recall, latency and billing vary by service.

See the [operator guide](docs/guide.md#verify) for optional browser tools and the OpenSSL requirement. The [CI workflow](.github/workflows/ci.yml) runs the core suite on Linux, macOS and Windows.
