# TurnSafe Gateway security

## Report a problem privately

Use [GitHub private reporting](https://github.com/Lucifer-121-cmd/turnsafe-gateway/security/advisories/new). Include the gateway and Node.js versions, operating system, expected behavior and a minimal example with invented inputs. Leave out real prompts, credentials, private links, configuration files, backups, caches and activity exports. Keep sensitive details out of public issues.

## Access and destinations

- TurnSafe Gateway **2.0.0-rc.4** listens on `127.0.0.1` over plain HTTP. Keep the listener private. The dashboard and client API share that listener. Port forwarding exposes both.
- The private dashboard link unlocks management access, including changing providers and revealing local client keys. Keep the link, terminal output and administrator key private. Use `npm run portal` in a private terminal.
- Give each supported client its own generated local key. Enter upstream keys only in the provider settings or the supported environment profile. Keep keys out of URLs, model aliases, labels and screenshots. Use HTTPS for remote API roots. HTTP is accepted for loopback fixtures.
- A pinned key stays on its assigned profile. An administrator can still change that profile or its underlying provider. Following keys use the active profile in **Manual** mode. With [automatic routing](docs/guide.md#automatic-routing), every selected destination may receive the full conversation, tool outputs, files and other request data. Choose only providers authorized to receive it. Session affinity is temporary and cannot enforce isolation.
- Translation can change request fields, tool representations and response events. A successful catalog check does not establish inference permission. The release checks use synthetic providers. Verify the client, provider and model combination before sending sensitive material.
- Keep extra routes disabled unless required. Provider denials, authorization failures and hard session limits remain final. Do not use other credentials, model aliases, provider rotation or session changes to circumvent a refusal.

The [request size allowance](docs/guide.md#request-size-and-http-413) is separate from the optional token cap. The default is 128 MiB per body and 256 MiB across request buffers. Parsed data, transformations and replies use additional memory. Keep the listener private and choose limits appropriate for the available memory and concurrency.

## Applying Codex settings

The unlocked local portal can update the gateway user's Codex configuration. Protect the dashboard link as an administrator credential. The target is fixed by the gateway process. Apply requires a same-origin authenticated preview and confirmation for the current settings revision. A changed file invalidates the preview. Apply replaces the selected model, context window, auto-compact threshold and custom provider settings. Review model IDs returned by the upstream catalog before saving. Fetching a catalog does not modify Codex. Apply installs the selected local key in plaintext on disk, even if the gateway registry uses Secret Service. Prefer the manual environment variable option if that storage is unsuitable. The writer uses CC Switch-compatible atomic replacement, follows a configured Codex file symlink and preserves the link. The resolved target must be readable and writable by the gateway process. The adjacent timestamped backups contain the full prior configuration and can contain previous credentials. Treat them as private. See [Apply to Codex](docs/guide.md#apply-to-codex).

## Private files and backups

V2 uses `~/.turnsafe-gateway-v2`. V1 uses `~/.unified-gateway` by default. Keep the two data directories separate, including when setting `GATEWAY_DATA_DIR` or `--data-dir`. Use [encrypted backup and restore](docs/guide.md#migration-and-rollback) to transfer settings. A backup can restore revoked keys or an old destination, so preview it and review the restored configuration before connecting clients.

**Provider and client keys are plaintext by default.** On POSIX, use a private directory with mode `0700` and private files with mode `0600`. On Windows, restrict access to the account running the gateway. Linux [Secret Service protection](docs/guide.md#protecting-credentials) covers the registry and portal key. Backup encryption uses a separate passphrase. Keep backups and passphrases apart. Neither mechanism protects an already compromised running account.

| Data | Exposure and retention |
| --- | --- |
| `fold-cache/` | Optional. Generated history quotes can contain private text. AES-256-GCM protects each entry with a key stored separately in **the same folder**, `fold-cache/.key`. Anyone who copies the folder can obtain both the key and the data. Entries expire after 24 hours and are pruned during use. **Recovery & logs → Clear cache** removes managed entries, the key and in-memory compaction checkpoints. |
| `fold-archive/` | **Plaintext**, including with keyring or cache encryption enabled. If an enabled input limit requires quotes to be omitted, the gateway saves them here before forwarding. They can include prompts, source code, tool results, media and credentials quoted in a conversation. Files persist until [manual removal](docs/guide.md#private-fold-archives). Clearing the cache leaves these files intact. |
| `sessions.json` and `usage.json` | Local fingerprints, counters and usage metadata, including model identifiers. Protect them as operational records. |
| `activity.jsonl` and **Export recent JSONL** | Include names and model identifiers. The on-disk log requires `--log`. Protect and rotate it separately. |
| **Analytics → Export CSV** | Generated row labels, counts and timing information for the selected provider or model groups. The displayed names stay out of the file. |
| **Activity → Download logs** | The filtered JSON file uses per-file labels. Times, byte sizes, token counts and recognized errors may still identify a run. Review it before sharing. No automatic upload occurs. |

The registry backup excludes conversation archives, cached quotes, cache keys, checkpoints, session counters, activity and usage records. Keep the complete data directory out of source control, shared folders and public support reports. Disabling a feature can leave previously written files in place.

## Operational limits

Quoted replies and tool outputs can contain untrusted instructions. Folding changes how a model sees earlier content and cannot guarantee recall. Provider work and billing can begin before a failed connection becomes visible. Use one total attempt for operations where replay would be costly, and disable retries in the calling client. Optional automatic compaction can send older history to the selected provider and incur additional charges.

If a credential leaks, revoke or rotate it at its source. Review dependent clients, saved destinations and any backups that may contain the old credential. Treat files containing the leaked value as sensitive even after rotation.
