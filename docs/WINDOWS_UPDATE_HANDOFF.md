# Windows native update handoff (MCP-07)

This is the controller-side handoff protocol, not an unattended installer or an authorization to install.

## Owner-local invocation

Only the packaged executable accepts these exact native commands:

- `McpGo.exe --mcpgo-prepare-update=<UUIDv4>`
- `McpGo.exe --mcpgo-exit-update=<same UUIDv4>`

A command queues a bounded local request in the existing user's fixed McpGo profile; it does not open a window or start a controller if none is present. Exit code 0 means QUEUED only; exit code 2 is a refusal. Never retry an uncertain request. Read the receipt at `UpgradeHandoff/<UUIDv4>.json` in the profile. The controller marker is exclusive and heartbeated; requests expire after 15 seconds and bind to the current controller nonce. Claim files are retained to prevent replay. The marker is removed on ordinary shutdown. After an abrupt crash, a remaining marker disables the mailbox until the old controller and its receipts are reconciled; do not delete the marker merely because it looks old.

No renderer API, network listener, command execution, supplied filesystem path, or remote installer is exposed. The trust boundary is the existing same-user Windows profile; its ACL must remain restricted.

## Safe sequence

1. Verify installer/version/hash, CI and a versioned rollback backup outside the installation. Preserve credentials and state, including SQLite usage and open measurement checkpoints. Ensure all tasks were explicitly paused and there are no unresolved Send receipts, active slots, pending Smart V2 actions, active measurement workers, or other local operations. The native controller never pauses tasks automatically.
2. Submit prepare via an owner-authorized local runner that does not keep a Terminal job or browser queue active. Wait for a receipt; process exit or a queued request is not proof of success.
3. HELD means the existing authenticated host returned an identical generation, host PID, backend PID and bounded lease; current readiness and the required durable state fingerprints were checked again. It does not certify the backup, new bundle compatibility, or installation.
4. Immediately before submitting exit with the same UUID, the external runner must revalidate the backup, matching browser bundle, no new work and enough lease. Exit is accepted only by the same live controller, with fresh Terminal/Browser and AutoSend evidence, unchanged required state and matching authenticated host proof. EXIT_REQUESTED is a durable intent, not process exit.
5. The runner must independently confirm the exact controller exited, the host remains authenticated and the lease is valid, then carry out a verified compatible installer without killing the host or process tree. Verify new controller adoption and preservation of tasks, receipts, token permissions, chat bindings and measurement ledger. On any uncertainty stop; never replay Send or an unknown update operation.

All receipts deliberately report `canInstall:false`. BLOCKED, UNKNOWN, missing, expired or historical receipts cannot authorize installation. The controller-side protocol does not provide an atomic admission fence across independently accessed Terminal/Browser/AutoSend endpoints; the external runner must keep these quiescent and this remains an acceptance gap for a fully autonomous updater. Actual NSIS upgrade/downgrade and rollback are separate integration checks.
