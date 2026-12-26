# TurnSafe Gateway 1.3.0 verification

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

## What the tests measure

- The local HTTPS fixture checks request content on every attempt, including one older and one recent encrypted reasoning item. A transport retry must preserve the prepared bytes.
- The dashboard example with 189 turns keeps 80 recent turns unchanged, folds 109 and retains all 156 synthetic encrypted items in Auto mode. The test checks 317 supported text parts. It also checks that the provider's unreported removal count displays as unknown.
- A separate migration check created disposable settings and a backup with the previous Unified Gateway build. The renamed build reopened its saved port, Combined profile, client and provider keys, portal and encrypted registry. The previous build also restored a new backup. The keyring check used an in-memory Secret Service substitute.

These results show local behavior. The intermediate client simulates compatible HTTP forwarding. No live CC Switch instance or external model provider is required. Provider acceptance, reasoning reuse, model recall, latency and billing vary by service.

See the [operator guide](docs/guide.md#verify) for optional browser tools and the OpenSSL requirement. The [CI workflow](.github/workflows/ci.yml) runs the core suite on Linux, macOS and Windows.
