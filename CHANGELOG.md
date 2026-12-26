# Changelog

## Unreleased

- Activity now compares requested and provider-reported reasoning effort for Responses and Chat Completions. Request details show reasoning tokens and their share of reported output for the latest attempt, including streaming calls.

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
