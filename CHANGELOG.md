# Changelog

## 2.0.0-rc.4 - Dashboard limits and reasoning presets

- Added saved Request limits controls with Default and Large chats presets.
- Added Max, Ultra and Persistent reasoning choices.
- Activity and exported logs preserve requested and provider-reported effort separately.
- Unified Codex with the harness target selector and aligned Codex and harness configuration writes with CC Switch-compatible symlink resolution and atomic replacement.

## 2.0.0-rc.3 · Large requests and Codex models

- Raised the local per-request allowance from 32 to 128 MiB. Oversized uploads could fail before folding even with input token limiting off. Use `--max-body-mib` or `TURNSAFE_MAX_BODY_BYTES` to adjust it. Chunked uploads reserve only the bytes received.
- Added a request size warning at 85%. Activity and its downloadable report distinguish upload, prepared request, token and upstream 413 errors. Reduced temporary copies of long histories.
- Added **Fetch models** and a required model selection when adding or editing providers. Saved credentials can be reused at the same API root. Providers without a catalog accept an exact manual ID.
- Added editable Codex context and auto-compaction settings, defaulting to 1,000,000 and 950,000 tokens. **Apply to Codex** and the manual TOML include the selected model and both settings. Reapply after changing them. A pool must have a common model ID or alias.

## 2.0.0-rc.2 · Apply to Codex

- Added a reviewed local Codex settings update with an automatic private backup and time-limited Undo. Both manual and automatic setup use the `custom` provider ID.
- Added a separate per-profile Codex subagent limit. Apply defaults to off, with the lowest eligible limit used for automatic routes. Existing client files stay untouched until confirmation.
- Added an isolated resume test. A saved chat with provider ID `custom` retained its history and its earlier tool declaration on Codex CLI 0.180.0. Restart and use a fresh chat to pick up disabled spawning.

## 2.0.0-rc.1 · Routing, translation and history controls

This release candidate was checked with synthetic local providers and the installed Codex and Claude Code CLIs. Live provider access, model behavior and production client settings remain unverified.

### Before upgrading

- V2 starts with an independent data directory at `~/.turnsafe-gateway-v2`. Keep V1 in `~/.unified-gateway` or its existing custom directory. Use the [encrypted backup and restore procedure](docs/guide.md#migration-and-rollback) for a copy of saved settings. Run each version on its own port during a trial.
- Fresh profiles use **RelayDesk** unless you choose **TurnSafe** or **Combined**. New folding settings default to Classic, Preserve text, Stable, 80 turns and the local input limit off. Restored profiles retain prior choices and legacy defaults. Automatic routing, fold caching and context recovery require explicit configuration.

### Connections and delivery

- Added [provider protocols and model rules](docs/guide.md#provider-protocols-and-models) for supported Responses, Chat Completions, Messages and Google Generate Content calls, including JSON replies and streaming. Exact aliases, ordered model fallbacks and an effort override are available per provider. Native remains the default for existing Responses and Chat Completions routes.
- Added [automatic routing](docs/guide.md#automatic-routing) for following keys. Select the participating profiles and choose Failover, Round robin, Weighted or Least latency. Session affinity is optional. Pinned and environment keys stay on their profiles. Provider-managed state has additional destination checks.
- Retained finite attempt and time limits. Recognized hard session limits, provider access refusals and exhausted quota stop delivery. The gateway does not switch providers to evade those errors.

### History and operations

- Added the disposable `npm run demo`, client-specific connection instructions, request breakdowns by provider and model, and filtered CSV export. The existing Activity JSON download includes recognized protocol and retry diagnostics.
- Extended input budgeting to measure provider-facing requests after conversion. Protected opaque agent messages and linked tool groups stay together. Distinct session hints separate counters and checkpoint reuse even when a prompt cache key is shared.

- Added [Windowed and Maximal folding](docs/guide.md#folding-strategies), plus an [optional encrypted cache](docs/guide.md#local-fold-cache) for reusable folded quotes. Plaintext input-limit archives remain separate.
- Added opt-in [provider compaction recovery](docs/guide.md#optional-provider-compaction) after a structured Responses context-length error. A fresh recovery normally uses three attempts, including the failed inference, the compact call and the retry.
- Updated the dashboard with provider health, traffic, capacity, routing, history and recovery information. Added manual catalog checks for configured providers, health reset and cache clearing. Expanded regression, DOM and browser checks using local fixtures. See [verification](VERIFICATION.md).

## 1.3.1-rc.5 · Optional input limit (unreleased)

- Added **Limit input tokens** to TurnSafe and Combined profiles. Existing profiles keep the cap enabled. Turning it off preserves the saved amount and keeps regular turn folding active without token-based archiving.
- Try an earlier fold if the normal history window exceeds the cap. Keep recent reasoning and linked calls intact. For older encrypted items, use available summaries or omission notices when needed to fit. Stop locally if the protected input still exceeds the cap.
- Refined the estimate for long and mixed-case strings, and show the estimated contribution of encrypted reasoning in Activity. Downloaded logs include the original estimate when an earlier fold fits the request.

## 1.3.1-rc.4 · Activity downloads (unreleased)

- Added **Activity → Download logs** for a filtered JSON snapshot with per-file labels for providers, profiles, models and sessions. Freeze holds the selection. The existing JSONL export remains available separately.
- Keep provider HTTP status, recognized error codes, reported turn counts and retry causes with each attempt so a later success preserves the earlier failure details.
- Included the [standalone proxy patch](VERIFICATION.md#standalone-proxy-patch) for the original 0.1.0 source tree.

## 1.3.1-rc.3 · Standalone comparison (unreleased)

- Fixed histories where a later tool call reused a completed call ID and prevented earlier turns from folding. Parallel calls and multiple outputs stay linked. Ambiguous overlaps stay native.
- Restored the original omission notice for older encrypted reasoning without a summary in Standalone mode. Recent reasoning stays unchanged.
- Improved estimates for mixed-length labels, numeric columns, punctuation and dense identifiers. Bundled small word tables for two encodings, with no installation step.
- Added `npm run verify:standalone` to compare the HTTP bodies sent by the original standalone, TurnSafe and Combined. It also checks the default token limit and restores the archived prefix to verify each omitted item.

## 1.3.1-rc.2 · Local trial (unreleased)

- Added an [estimated input limit](docs/guide.md#input-token-limit) to TurnSafe and Combined. It defaults to 230,000 and can be changed by profile or launch environment. RelayDesk-only requests remain byte-preserving.
- Save the oldest complete groups of folded quotes in a private plaintext archive before omitting them from an oversized request. Include a count in the request. Stop locally if the remaining input cannot fit or storage fails.
- Protect the latest user request, linked tool calls, structured state and the native tail. Keep matching tool identifiers, interpreter text, custom input, search excerpts and approval decisions in text-preserving folds.
- Compare preflight estimates, thresholds, archive counts and provider-reported input in Activity. Warn at 85%. Recheck changed retries and preserve the original bytes of unchanged attempts.
- Added `npm run verify:budget` and oversized direct and simulated intermediary checks using disposable data.

## 1.3.1-rc.1 · Local trial (unreleased)

- Added [Standalone TurnSafe](docs/guide.md#standalone-turnsafe) as an optional history setting for TurnSafe and Combined profiles. Reasoning items and MCP tool lists share the recent window with replies and calls. Older reasoning is quoted from available summaries or marked as omitted. Existing profiles keep their settings.
- Added separate counts for structured history items and recognized provider turn-limit errors. Activity keeps the reported number when clear and omits the provider’s error text. Hard session limits still pass through without a retry.
- Added the running version to the dashboard, startup output and health endpoints so you can identify the build serving a request.
- Kept inline MCP result text when quoting older calls and marked name-only MCP tool lists as limited detail. Older reasoning without a readable summary gets an omission marker in quoted history, including Compact archives.
- Recognize hard session errors even with conflicting error fields, compressed JSON or an HTTP error carrying event frames. Forward errors beyond the inspection limit once.

## 1.3.0 · TurnSafe Gateway

The first combined release in the TurnSafe repository brings RelayDesk delivery, TurnSafe history folding, saved providers and a local dashboard together. Versions 1.0 through 1.2 below describe the development builds of Unified Gateway. For the older standalone proxy, see the [legacy branch](https://github.com/Lucifer-121-cmd/turnsafe-gateway/tree/legacy).

### Upgrading

- Use Node.js 24 or newer. The default port changes from 20128 on TurnSafe Proxy to 20570 on the gateway. See [migration and rollback](docs/guide.md#migration-and-rollback).
- The gateway preserves provider session IDs. It no longer rotates them, and the standalone bundle gate remains on the legacy branch.
- Existing Unified Gateway installations retain their data directory, saved port, keys, profiles and backup format.

### Encrypted reasoning preservation

- Auto keeps client-supplied encrypted reasoning intact when folding older Responses history in Preserve text mode. Existing profiles use Auto after restart. Stable changes the fold boundary less often. Summaries provides compatibility with older providers.
- Added a bounded fallback for structured rejections before output and protected the recent history. When a provider identifies one invalid older item, the correction affects that item alone.
- Added independent, opt-in controls for provider compaction and the standalone compaction endpoint. The latter now requires a dedicated switch even if extra routes were enabled previously.
- Added local retention counts and separate provider feedback to History. Unknown reuse stays visibly unknown. No encrypted contents or provider item IDs enter the new diagnostics.
- Count protected tool groups toward the history budget. Preserve provider compaction items and related state in order.

## 1.2.0 · Expandable history details

- Moved History below Estimated cost. Expand it for original, unchanged and folded turn counts, the rolling window and the number of requests with folding in this session.
- Added counts for converted items, checked text, media, reasoning summaries, encrypted omissions and compact-mode truncation. The gateway keeps the existing folding and forwarding rules.
- Clarified elapsed times and the distinction between turns, items and requests. Kept the drawer expanded through live updates and preserved keyboard focus.
- Kept a late compact-mode retry from replacing a newer request’s turn count in Sessions. Older servers can display the new layout with limited details until restarted.

## 1.1.1 · Live validation and reliability fixes

- Fixed the dashboard crash when latency data arrived. Added p50 and p95, clearer unpriced totals and recognized provider error codes in Activity.
- Corrected the dashboard inference check so partial and failed results are distinct from completed replies. An upstream client refusal now has a specific explanation.
- Added bounded handling of structured upstream errors before output and stricter Responses stream completion checks. The activity trace records terminal events separately from client disconnects.
- Counted connection failures on the final attempt and protected recovery probes from late results on other requests.
- Separated upstream failures from local capacity and daily-limit rejections. Corrected mixed usage accounting and excluded unreported client refusals from token estimates.
- Wait for outstanding accounting and flush usage before releasing the writer on shutdown.
- Added repeatable HTTPS load checks and expanded the suite to 104 tests. See [verification](VERIFICATION.md) for the current test scope.

## 1.1.0 · Provider health and usage

- Added passive per-provider health and circuit breakers without background requests.
- Added user-maintained model pricing and context cards, provider usage totals, labelled approximate estimates and optional daily profile caps.
- Added per-profile concurrency limits.
- Added opt-in Linux Secret Service encryption for the registry and portal key.
- Added passphrase-encrypted backup, preview and restore commands.
- Added regression cases for the new behavior.
- 81 regression tests pass across analytics, gateway modes, provider management, delivery, history and encrypted storage.
- Offline smoke, syntax checks, saved-port conflict handling and archive integrity checks pass.

## 1.0.0 · Unified gateway

- Introduced one gateway for RelayDesk, TurnSafe and Combined modes.
- Added provider/profile/key management, saved-port conflict prompts and the initial activity dashboard.
