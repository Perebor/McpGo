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

All receipts deliberately report `canInstall:false`. BLOCKED, UNKNOWN, missing, expired or historical receipts cannot authorize installation.

## Admission fence and offline directory transaction

The Windows controller provisions a separate, fixed same-user gate directory (`userData + '-maintenance'`), outside the application/profile backup trees. The Node and Python service adapters share the exclusive `maintenance.json` marker and individual durable operation claims. A service claims first and checks the fence again before admission; the coordinator closes admission first and then checks for claims. Stale claims/markers are not automatically stolen or expired. Terminal health also reports whether the full durable job registry is idle, including unresolved request claims; a finished HTTP call is not a finished detached job. Existing requests must finish, and explicitly paused tasks/receipt checks still apply. The authenticated AutoSend status and fixed health routes remain readable. Controller changes and supervisor launches/recovery respect the fence. Native prepare/exit additionally require the matching transaction ID, drained gate, fresh telemetry and confirmed idle durable jobs.

`windows/app/upgrade-runner.cjs` implements a local offline directory-distribution transaction, callable only by trusted local orchestration code. It requires disjoint paths, pinned complete tree digests, independently proven offline state and caller-verified Windows ACL isolation. It creates a new versioned backup of both complete installation and profile trees, verifies SHA-256 manifests, stages the candidate on the installation volume, journals intent before rename and verifies the resulting installation and byte-identical profile. It returns VERIFIED only after the supplied independent check and another offline/integrity check. On a confirmed failure it restores the original directory, preserving the failed candidate and backup. If the profile changed, a process is not proven offline, or rollback integrity is unknown, it retains the gate and recovery material (RECOVERY_REQUIRED), rather than overwriting unknown data. No automatic replay, PID-only lock takeover, generic shell execution, or live profile restore is authorized. The gate is not a sandbox against arbitrary same-user code, raw private backend access, or clients that ignore its protocol.

The offline directory path was tested against actual preview.45/46 Windows package directories on a separate restricted-ACL synthetic profile. It is not an NSIS transaction (registry, shortcuts, installed uninstaller and installer rollback are not covered). The external native-handoff-to-installer adapter still needs integration and a real isolated installer test; do not point this directory runner at the current installed app. A new controller bootstrapped from a version that lacks the fence requires the supported old-version handoff. No new-work admission is granted merely by a successful backup or an EXIT_REQUESTED receipt.