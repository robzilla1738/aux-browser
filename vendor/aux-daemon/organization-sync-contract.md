# Organization sync

Aux creates one engine per daemon account and follows the
`reconcileAgentFileSync` lifecycle. The bridge accepts only explicit regular-profile routes;
the engine checks account user, incarnation, key generation and enabled state around awaited I/O.
The encrypted drive helpers own CSK access. This engine installs no tRPC procedure of
its own: the bindings expose `organizationSync.status(accountId)` and
`organizationSync.trigger(accountId)`, and the Sync page reaches them through the two additive
procedures `sync.overview` and `sync.trigger` ([sync-controls-contract.md](sync-controls-contract.md)).

`status` resolves to `{status,lastSynced,error,restore:{completed,total},pending}`.
`status` is `off`, `idle`, `syncing`, `pending`, `synced`, or `error`; timestamps are epoch ms.
`error` is null or a diagnostic code/message. `restore` counts planned native ops acknowledged
(including deferred inbox ops), not loaded profiles. `pending` maps drive paths to
`{reason,retryAt?}`; reasons include quota, rate, too-large and protected.
`trigger` resolves only after a complete pass and atomic state replacement; rejection must be
shown as failure. Neither hook proves UI restoration or native parity.

The existing experimental `sync` preference gates all work; internal
`experimental.organizationSync === false` additionally stops organization passes without deleting
remote files. This is a category gate for the whole organization category. Pins/Spaces/bookmarks
are not independently gated. Account sign-out leaves local organization and the state file intact.
The card must use the settings owner's validated update path; this implementation adds no route
or UI. Manual retry uses `trigger`, never a direct native bridge command.

Verification remains host-only. Parent owns native build, launch and two-Mac checks. These sources
must not be treated as evidence of a successful native export/apply or cloud round trip.
