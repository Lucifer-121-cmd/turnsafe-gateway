# TurnSafe Gateway security

## Report a problem privately

Use [GitHub private reporting](https://github.com/Lucifer-121-cmd/turnsafe-gateway/security/advisories/new) for a suspected vulnerability. Include your gateway and Node.js versions, operating system, expected behavior and a minimal example with invented inputs. Leave out real prompts, credentials, local configuration, private links and activity exports. Keep sensitive details out of public issues.

## What the gateway protects

- The service binds to `127.0.0.1` and uses plain HTTP locally. Keep the listener private. For remote access, use a protected tunnel and restrict who can access the forwarded port.
- The dashboard, clients and providers use separate credentials. The private dashboard link grants management access, including access to local client keys. Treat it like a password. Use a private terminal for `npm run portal`.
- Use HTTPS for remote provider API roots. Choosing a provider allows it to receive request content. A client following the active profile can send existing conversation history to a new destination after a switch. Pin a client key to a profile when its destination should stay fixed.
- Default storage is `~/.unified-gateway`. Provider and client keys are **plaintext by default**. Use a dedicated account and private directory. POSIX permissions are 0700 for the directory and 0600 for private files. On Windows, restrict access using the account's file permissions. Linux Secret Service protection and passphrase-encrypted backups are [optional](docs/guide.md#protecting-credentials).
- **Activity → Download logs** creates a local JSON snapshot with per-file labels for providers, profiles, models and sessions. It includes timing, token counts and recognized status codes. Review these details before sharing. No upload happens automatically.
- **Export recent JSONL** and the optional disk log include names and model identifiers. Keep these files, credentials, archives and backup passphrases outside source control.

## Folded conversation archives

TurnSafe and Combined use an estimated input cap by default. When eligible folded quotes must leave an outbound request, the gateway saves those quotes under `fold-archive/` in the private data directory. **These files are plaintext, even with keyring protection.** They can contain sensitive text, tool arguments, results, media, source code and credentials quoted in a conversation. Access is restricted to the owner on POSIX. On Windows, use a private account and directory permissions. Directory hashes are identifiers and provide no confidentiality.

There is no automatic expiry or reinjection. Registry backups exclude these files. An interrupted save may leave unused chunks. Keep the entire directory private and exclude it from shared folders, source control and support reports. See [manual recovery and deletion](docs/guide.md#private-fold-archives). The dashboard and activity log show counts and outcomes without the archived content or filenames.

## Limits

Quoted older tool output and replies may contain untrusted instructions. Folding preserves selected content and changes how the model sees it. It cannot guarantee recall. Provider processing or billing may begin before a connection fails. Set one total attempt to disable retries for requests where a duplicate would be costly.

If a credential leaks, revoke or rotate it at its source. Review saved profiles and dependent clients. A restored backup may reactivate older keys. See the [operator guide](docs/guide.md#backup-and-restore) before applying one.
