# TurnSafe Gateway V2

**2.0.0-rc.4** · [Quick start](#quick-start) · [Operator guide](docs/guide.md) · [Migration](docs/guide.md#migration-and-rollback) · [Test results](VERIFICATION.md) · [MIT](LICENSE)

Run one local gateway for coding clients. Save provider connections once, switch routes from the browser and inspect each request. TurnSafe handles conversation history. RelayDesk handles delivery. Both run in the same Node.js process. You can connect clients directly or keep CC Switch as an intermediary.

![TurnSafe Gateway V2 RC4 dashboard showing round robin across three providers, two queued requests and history folding statistics](docs/dashboard-rc4.png)

*In this example with simulated traffic, all three providers are busy and two requests are waiting in FIFO queues.*

[Activity](docs/activity.png) · [Analytics](docs/analytics.png) · [Provider editor](docs/provider.png) · [Routing editor](docs/routing.png) · [Codex setup](docs/codex-integration.png) · [Mobile view](docs/mobile-overview.png)

## Quick start

Use **Node.js 24 or newer**. Run the following commands from the extracted V2 directory or a checkout of V2. Run `npm install` once after cloning.

### Try the dashboard without a provider key

```sh
npm run demo
```

Open the private link printed in your terminal. In **Activity**, inspect three examples across four provider rows. The history example quotes 40 of 120 assistant turns. The failover example shows a simulated 503 followed by a successful response on a second provider. The third example translates Chat Completions to Responses and back. The demo uses simulated token counts and separate temporary storage. Press Ctrl+C to remove the demo data, or let the demo stop after 15 minutes.

### Connect your own provider

```sh
npm start
```

1. Open the **private dashboard link** in the terminal. Run `npm run portal` if you need the link again. Keep it private because it grants administrator access.
2. In **Overview**, enter the provider name, protocol, API root and upstream key. Click **Fetch models** and choose a model. If the provider has no catalog, enter its exact model ID. A model is required to save.
3. Choose **Combined** for folding and delivery retries. The initial selection is RelayDesk, which leaves folding off. Save the provider to create its profile and use the shared local client key. New provider forms can create a provider-specific key when a fixed route is preferred.
4. In **Client setup**, choose your client and copy the local address and shared key. Switch providers through the active profile or a routing pool without changing client credentials. Use **Install in a harness** to apply the gateway connection to Codex, Claude Code, Claude Desktop, Gemini CLI, OpenCode, OpenClaw, Hermes, Pi, MiniMax Code, Kimi Code, DeepSeek Harness, Antigravity, Oh My Pi, WorkBuddy, CodeBuddy CLI, GitHub Copilot CLI, ZCode, Qoder CLI, Step Code or Grok Build. Codex also keeps its dedicated settings panel for model, context, auto-compact and subagent preferences.
5. Use a short, non-sensitive trial request. **Test inference** asks for confirmation before sending a potentially billable request. Open **Activity** for the attempt timeline, token counts, cost estimates and **History**.

The default API base is `http://127.0.0.1:20570/v1`. An interactive launch prompts for another port if the preferred one is busy and saves the new port after startup succeeds. Use the address in **Client setup**. Edit a saved provider under **Providers & routing**. Re-enter the upstream key if you change its URL.

### Request limits

Open **Request limits** in the dashboard to save the maximum request size and shared buffer. The default is **128 MiB per request** and **256 MiB shared**. Use the **Large chats** preset for **256 MiB per request** and **1 GiB shared**, or enter custom values up to 512 MiB per request and 4 GiB shared. Launch flags override saved values for that run.

The byte limit is separate from the optional TurnSafe token limit. Requests already in progress keep their original limits.

### Apply to Codex

Choose **Client setup → Codex → Edit model settings** to select a model and adjust **Context window** (1,000,000 tokens) and **Auto-compact at** (950,000 tokens). The threshold must be below the window. Save the provider, then review the values in **Client setup**. The gateway writes these values only when you confirm **Apply to Codex**. Use sizes the model supports.

The subagent limit defaults to **0** for new chats. A positive limit counts child agents separately from the main chat. Save any limit change, select **Apply to Codex**, review the destination and confirm. Restart Codex. Resumed chats may still carry the tools they started with.

The gateway updates the top-level `model`, `model_context_window` and `model_auto_compact_token_limit` settings, sets `model_provider = "custom"`, replaces the `[model_providers.custom]` table and saves the selected local client key in plaintext. It backs up the previous file beside `config.toml`. Apply affects Codex on the gateway computer. The demo cannot write client settings. [View the setup panel](docs/codex-integration.png).

### Install in a harness

In **Client setup**, choose a target under **Install in a harness**, review the detected config path and confirm. TurnSafe writes on the machine running the gateway, so the same dashboard can manage a headless server through an SSH-forwarded port. Codex, Claude Code, Claude Desktop, Gemini CLI, OpenCode, OpenClaw, Hermes, Pi, MiniMax Code, Kimi Code, DeepSeek Harness, Antigravity, Oh My Pi, WorkBuddy, CodeBuddy CLI, GitHub Copilot CLI, ZCode, Qoder CLI, Step Code and Grok Build are available in the same selector. Each target shows its protocol, and targets without a compatible route are disabled.

The target receives the local gateway address, selected model and generated TurnSafe client key. The upstream provider key stays in TurnSafe. Existing configuration values are retained, and every replaced file is backed up before replacement. Writes use CC Switch-compatible atomic replacement and follow a configured file symlink while keeping the symlink in place. JSON, YAML and TOML formatting and comments may be normalized. Claude Desktop and DeepSeek Harness update their related profile files together. Step Code updates its provider catalog and default selection together. Use a shared model across every eligible provider in a routing pool, or use a pinned key when the models differ. Restart a harness if it does not reload its settings automatically.

## Choose a mode per profile

| Mode | History | Delivery |
| --- | --- | --- |
| RelayDesk | No local folding or input token cap | Retry eligible temporary failures |
| TurnSafe | Apply history settings and optional cap | Only eligible history corrections and opted-in recovery |
| Combined | Apply the same TurnSafe settings | Share an attempt budget across recovery and eligible delivery retries |

A new profile allows three attempts in total. Retrying can incur charges. Use one attempt to disable gateway replays. Delivery stops retrying once output has reached the client. A hard provider refusal, session limit or exhausted quota ends the request.

## How requests travel

- **Manual** uses the active profile. A pinned key always uses its assigned profile. The first key normally follows the selected route. Additional provider keys normally start pinned.
- **Automatic routing** uses only profiles you select. Choose priority failover, round robin, weighted routing or least latency. Every selected destination could receive the conversation. [Review affinity and provider-managed state](docs/guide.md#automatic-routing) before enabling a pool.
- **Endpoint conversion** works in both directions among Responses, Chat Completions, Anthropic Messages and Google Generate Content for supported JSON and streaming requests. In **Providers & routing**, choose the API the provider offers and enable **Convert all client formats**. For a Chat-only service, choose **OpenAI Chat Completions** and keep Codex on Responses. [Routing examples and limitations](docs/guide.md#provider-protocols-and-models).
- **Model rules** support exact aliases, ordered fallback models and an optional reasoning effort override. Activity distinguishes the requested effort from a value explicitly reported by the provider.

## How much history reaches the provider?

New folding profiles start with **Classic**, **80 turns**, **Preserve text**, **Stable**, and **Limit input tokens off**. Edit these under **Profiles**. TurnSafe checks the first full request of a resumed conversation. A new conversation can have zero model turns. Assistant replies and tool calls count. User messages do not.

| Strategy | Example with a simple sequence of replies |
| --- | --- |
| Classic | With Stable on Responses, crossing 80 quotes eight older turns. The next seven requests can reuse that boundary. |
| Windowed | With a threshold of 80 and retention of 56, turn 81 quotes 25 turns. At turn 106, another 25 become eligible. |
| Maximal | Fold eligible older groups on every request while protecting the latest exchange, current prompt, instructions and pending calls. |

**Older history** controls the representation. Preserve text quotes supported older content with labels. Standalone TurnSafe uses the legacy window that also counts reasoning items and tool lists. Compact can shorten text. Tool groups and protected records can shift any boundary. [Read about the strategies](docs/guide.md#folding-strategies).

**Seeing HTTP 413 with the token limit off?** The gateway checks the uploaded request before folding. Large history, encrypted reasoning and attachments can reach the separate byte ceiling. V2 now accepts **128 MiB** per request by default, up from 32 MiB. **Activity** identifies upload size, prepared size, local token limit or provider refusal. [Request size and HTTP 413](docs/guide.md#request-size-and-http-413)

**Limit input tokens** is optional per profile. When enabled, it defaults to **230,000 estimated input tokens**. TurnSafe estimates the assembled request, warns at 85%, and saves eligible older quotes to a private **plaintext** archive before removing them. The remaining request includes a count. A protected request that still exceeds the cap returns HTTP 413 locally. A failed archive save returns HTTP 507. Actual provider tokenization can differ. [Input limits and archive recovery](docs/guide.md#input-token-limit)

### What does 189 → 80 mean?

In [this example](docs/history-folded.png), the client sent 189 turns. The gateway retained 80 in native form and represented 109 as quoted history. **Session requests folded** counts requests where folding happened. The same old turns can appear in many requests. A provider can maintain its own counter. [Reading History](docs/guide.md#reading-history) explains what each number measures.

Encrypted reasoning is opaque. Compatible Responses requests can preserve supplied encrypted items. A protocol change can omit them. Client compaction can remove earlier records before the gateway sees them. No setting guarantees recall. Optional [provider compaction](docs/guide.md#optional-provider-compaction) uses a supported provider operation and may cost extra.

## Upgrading

V2 keeps its settings in `~/.turnsafe-gateway-v2`. Keep V1 in its own directory. To run V2 alongside a V1 installation, choose a different port and specify the V2 data directory explicitly.

```sh
npm start -- --data-dir "$HOME/.turnsafe-gateway-v2" --port 20571
```

- [Copy V1 providers and keys](docs/guide.md#copy-saved-v1-settings-with-an-encrypted-backup) with a passphrase-encrypted backup. Preview the restore before applying it. A restore replaces V2 settings and can reactivate old keys.
- [Import RelayDesk or add the legacy environment profile](docs/guide.md#earlier-proxies-and-environment-profiles). Keep older services and their data separate.
- Leave your current client route in place until the new one is verified. A client can keep using its existing route while you try the demo.

## Privacy and verification

The gateway listens on loopback. Credentials are private plaintext by default. Linux users can opt into [Secret Service](docs/guide.md#protecting-credentials). The optional encrypted fold cache stores its key beside its entries. Input-limit archives remain plaintext. **Activity → Download logs** exports the visible rows with names replaced by per-file labels. **Analytics → Export CSV** saves a filtered provider or model breakdown with generated labels. Full JSONL includes names and model IDs. Review any export before sharing it.

```sh
npm run check
npm test
npm run verify:budget
npm run verify:offline
npm run verify
npm run verify:load
```

The last two checks use loopback sockets. The load test also needs OpenSSL. [Verification](VERIFICATION.md) covers optional direct CLI, browser and legacy checks. See [security notes](SECURITY.md) and the [changelog](CHANGELOG.md) for operational limits.

## License and credits

[MIT](LICENSE) © 2026 Lucifer-121-cmd. TurnSafe Gateway brings together [TurnSafe Proxy](https://github.com/Lucifer-121-cmd/turnsafe-gateway/tree/legacy) and [RelayDesk Proxy](https://github.com/Lucifer-121-cmd/relaydesk_proxy). [Codex Session Filter](https://github.com/nayumiDEV/Codex-Session-Filter) inspired the V2 dashboard, routing and history options. This is an independent Node.js implementation. The package includes no third-party proxy executable, system tray, updater or background client database repair service.

The settings editor bundles the parser from [toml-eslint-parser 0.10.0](https://github.com/ota-meshi/toml-eslint-parser) under its [MIT license](licenses/toml-eslint-parser.txt). The estimator uses a [subset of gpt-tokenizer 3.4.0 encoding data](src/word-ranks.json). [Rebuild instructions](scripts/build-word-ranks.cjs), [Tabler icon license](web/tabler-LICENSE.txt) and [font licenses](web/fonts) are included.
