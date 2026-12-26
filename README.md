# TurnSafe Gateway

**One gateway. Reliable delivery. Longer conversations.**

[![CI](https://github.com/Lucifer-121-cmd/turnsafe-gateway/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/Lucifer-121-cmd/turnsafe-gateway/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/Lucifer-121-cmd/turnsafe-gateway?color=2057bd)](https://github.com/Lucifer-121-cmd/turnsafe-gateway/releases/latest) [![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-166534)](https://nodejs.org/) [![MIT](https://img.shields.io/badge/license-MIT-334155)](LICENSE)

TurnSafe Gateway is a local proxy for coding assistants that use the OpenAI-compatible Responses or Chat Completions APIs. It combines **TurnSafe** history folding with **RelayDesk** streaming retries. Save providers once, connect your client directly or through CC Switch, and see what happened to each request.

[Quick start](#quick-start) · [Upgrade from TurnSafe Proxy](#upgrading) · [Operator guide](docs/guide.md) · [Releases](https://github.com/Lucifer-121-cmd/turnsafe-gateway/releases)

![TurnSafe Gateway dashboard showing 30 delivered requests, five retries and ten requests with folding on a demo provider](docs/dashboard.png)

*Demo traffic from a local test provider. Times and costs are illustrative.*

## Quick start

Install **Node.js 24 or newer**. The dashboard and fonts ship with the gateway. There are no runtime dependencies to install.

```sh
git clone https://github.com/Lucifer-121-cmd/turnsafe-gateway.git
cd turnsafe-gateway
npm start
```

You can also [download the release ZIP](https://github.com/Lucifer-121-cmd/turnsafe-gateway/releases/latest), extract it, and run `npm start` in the extracted folder.

1. Open the **private dashboard link** printed in your terminal. Run `npm run portal` in a second terminal if you need the link again. Keep it private.
2. Enter a provider name, API root such as `https://api.example.com/v1`, and provider key. Pick the endpoints your provider supports. Choose **Combined** for both engines and click **Save provider**.
3. In **Client setup**, copy the **local client key** and base URL into your coding assistant or CC Switch. Use the model ID your provider accepts. Keep the provider key in the gateway.
4. Send a request and open **Activity**. Click its row to see each attempt, the outcome, and how much history changed. The optional **Test inference** sends a real request and can incur charges.

The default base URL is `http://127.0.0.1:20570/v1`. If the port is busy, enter another port at the prompt. The gateway remembers it. Use the address shown in **Client setup** after a change.

## Choose a mode per profile

| Mode | What happens to a request | When to choose it |
| --- | --- | --- |
| **RelayDesk** | Keeps the original body and retries eligible temporary failures before output starts. | Streams sometimes drop or the provider returns temporary errors. |
| **TurnSafe** | Converts older supported turns to quoted history while keeping recent messages and linked tool results together. | Your provider limits how many structured turns it accepts. |
| **Combined** | Prepares history and handles delivery within one shared attempt budget. | You need both protections on a single route. |

New providers default to RelayDesk. Profiles default to **three total attempts**. Once output reaches the client, the gateway stops retrying. The provider may still bill an interrupted attempt. Set attempts to one to disable replays.

## How requests travel

```text
Coding assistant ───────────────┐
                                ├── TurnSafe Gateway /v1 ── Selected provider
Coding assistant ── CC Switch ──┘           │
                                      Active or pinned profile
                                      TurnSafe history handling
                                      RelayDesk delivery
                                      Local dashboard
```

Both engines run inside one process. A key that follows the active profile lets you switch providers centrally. A pinned key stays on one profile. Each request goes to one provider. Review the destination before switching because the next request can include the conversation so far.

- **Providers** lets you edit a saved name, URL or key. A URL change requires re-entering the provider key.
- **Activity** shows retries, timing, estimated costs and history details. Open a request’s [Reasoning section](docs/guide.md#reasoning-effort) to compare the requested effort with the provider’s report and see the share of output tokens used for reasoning. **Sessions** shows how many requests needed folding.
- **Profiles** lets you set the history window, retry budget, concurrency and estimated daily spending limit.

See [direct client and CC Switch setup](docs/guide.md#connect-a-client), [API routes](docs/guide.md#api-routes) and [provider settings](docs/guide.md#connect-a-provider).

## What does 189 → 80 mean?

For this example, the client sent **189** assistant replies and tool calls. TurnSafe kept **80** in their original form and represented **109** as quoted history. A new chat can show **0 → 0**. TurnSafe checks the history on each request, including a resumed chat.

<details>
<summary>See the history report and encrypted reasoning settings</summary>

| Activity → Request details → History | Profiles → Older history |
| --- | --- |
| ![History report for a demo request with 109 folded turns](docs/history-folded.png) | ![Profile editor showing Stable reasoning and optional provider compaction](docs/reasoning-settings.png) |

</details>

With **Preserve text** and **Auto**, TurnSafe forwards client-supplied encrypted reasoning items intact on supported Responses requests. The [compatibility policy](docs/guide.md#encrypted-reasoning-in-responses) describes when older items can fall back to summaries. A local count cannot prove that a provider reused them.

Folding changes how the model sees older content. It cannot recover material removed by client compaction, guarantee a smaller token count, or override a provider's session and quota limits. [Learn how to read History](docs/guide.md#reading-history).

## Upgrading

| Your current installation | What to do |
| --- | --- |
| **TurnSafe Proxy 0.x** | The original code and instructions remain on [`legacy`](https://github.com/Lucifer-121-cmd/turnsafe-gateway/tree/legacy). The new app uses Node.js 24+, defaults to port `20570` instead of `20128`, and preserves provider session IDs. Add a provider in the dashboard or use `npm start -- --turnsafe-env` with the [required environment settings](docs/guide.md#migration-and-rollback). |
| **RelayDesk Proxy** | [Preview an import](docs/guide.md#migration-and-rollback) before applying it. Imported profiles start in RelayDesk mode. |
| **Unified Gateway** | Stop the old process after active requests finish and start this checkout using the same data directory. The existing `~/.unified-gateway` path, client keys, saved port, backups and keyring identifiers still work. |

For a clone of the original repository, update the remote before your next pull.

```sh
git remote set-url origin https://github.com/Lucifer-121-cmd/turnsafe-gateway.git
```

See [migration and rollback](docs/guide.md#migration-and-rollback) for a side-by-side trial and differences from the old proxy.

## Privacy and verification

The gateway listens on loopback. Requests go to the provider you select. **Credentials are stored in a private plaintext file by default.** Linux users can [enable keyring protection](docs/guide.md#protecting-credentials). Keep administrative links, data files and backups out of source control.

```sh
npm run check
npm test
npm run verify:offline
npm run verify
npm run verify:load
```

The checks use disposable data and synthetic providers. The load test requires OpenSSL. See [verification results](VERIFICATION.md), the [security policy](SECURITY.md) and the [changelog](CHANGELOG.md).

## License and credits

[MIT](LICENSE) © 2026 Lucifer-121-cmd. TurnSafe Gateway brings together [TurnSafe Proxy](https://github.com/Lucifer-121-cmd/turnsafe-gateway/tree/legacy) and [RelayDesk Proxy](https://github.com/Lucifer-121-cmd/relaydesk_proxy). The [Tabler icons](web/tabler-LICENSE.txt) and [bundled fonts](web/fonts) retain their original licenses. This independent project has no affiliation with the clients or providers it supports.
