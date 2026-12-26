# TurnSafe Gateway security

## Report a problem privately

Use [GitHub private reporting](https://github.com/Lucifer-121-cmd/turnsafe-gateway/security/advisories/new) for a suspected vulnerability. Include your gateway and Node.js versions, operating system, expected behavior and a minimal example with invented inputs. Leave out real prompts, credentials, local configuration, private links and activity exports. Keep sensitive details out of public issues.

## What the gateway protects

- The service binds to `127.0.0.1` and uses plain HTTP locally. Keep the listener private. For remote access, use a protected tunnel and restrict who can access the forwarded port.
- The dashboard, clients and providers use separate credentials. The private dashboard link grants management access, including access to local client keys. Treat it like a password. Use a private terminal for `npm run portal`.
- Use HTTPS for remote provider API roots. Choosing a provider allows it to receive request content. A client following the active profile can send existing conversation history to a new destination after a switch. Pin a client key to a profile when its destination should stay fixed.
- Default storage is `~/.unified-gateway`. Provider and client keys are **plaintext by default**. Use a dedicated account and private directory. POSIX permissions are 0700 for the directory and 0600 for private files. On Windows, restrict access using the account's file permissions. Linux Secret Service protection and passphrase-encrypted backups are [optional](docs/guide.md#protecting-credentials).
- Activity records include labels, model identifiers and timing. Avoid sensitive names and inspect exports before sharing. Keep data files, credentials and backup passphrases outside source control.

## Limits

Quoted older tool output and replies may contain untrusted instructions. Folding preserves selected content and changes how the model sees it. It cannot guarantee recall. Provider processing or billing may begin before a connection fails. Set one total attempt to disable retries for requests where a duplicate would be costly.

If a credential leaks, revoke or rotate it at its source. Review saved profiles and dependent clients. A restored backup may reactivate older keys. See the [operator guide](docs/guide.md#backup-and-restore) before applying one.
