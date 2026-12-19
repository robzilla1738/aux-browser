# Sync controls projection

The additive authenticated tRPC procedures are `sync.overview` (query) and
`sync.trigger` (mutation), both using `accountProcedure`. `sync.status` and
`sync.resolveConflict` retain their contracts, including agent conflicts.
The router receives the additive procedures before dispatcher composition;
the dispatcher does not relax its replacement or authentication rules.

`sync.overview({accountId})` returns `{enabled, organization, progress, firstRestore}`.
`progress.agent` and `progress.chats` are owner-bound actual pass states with
`status`, `error`, `lastSynced`, `pending` and `restore: {completed,total}`.
Agent file totals are unknown (`null`); chat totals become known after pagination.
Busy, unacknowledged chats stay pending and cannot advance lastSynced. The organization
projection is exactly the guarded `organizationSync.status(accountId)` result:
`{status,lastSynced,error,restore:{completed,total},pending}`. Timestamps are epoch
milliseconds. The total counts planned native operations for the current pass; completed
excludes operations deferred into the durable inbox. Deferred work appears as
`pending["native-inbox"] = {reason:"native-inbox",count}` and cannot advance
lastSynced. A later pass clears it only after native export reflects replay.
While the inbox still holds operations and nothing else changed, a poll reads the
native count (which the status follows down) and runs no pass: a pass would plan the
same operations for the unfinished groups and queue them again. A remote change from
the browser while the engine waits on its inbox makes it look again 2 s later.

`sync.trigger({accountId})` requires local and remote sync enabled, awaits the
agent-file queue, actual chat discovery, then the guarded organization pass. A native error or
pending organization operation rejects the mutation. The extension displays the
rejection, and never announces restoration complete from this procedure.

For the native owner: project `enabled` and `organization` without renaming or
inventing counts. Display `sync_card_` only while an explicit first restore is
active; `organization.status === "synced"` alone cannot complete first restore,
since this projection has no chat restoration progress. Keep errors and pending
reasons visible and retry through `sync.trigger`, never the native apply bridge.
No native `getSyncStatus` or card implementation changed in this slice.

Implemented in source: versioned first-sign-in initialization preserves deliberate
pauses; the master pause is local before cloud I/O. The What syncs group writes
`experimental.syncChats`, `syncMemory`, `syncSpaces`, `syncSettings` and
`syncApiKeys`, preserving other preferences. All categories default on, independently
of the master switch. The corresponding producers and scans enforce these gates;
paused categories keep their server copies and pending local changes.

Spaces and Settings use separate guarded organization workers/checkpoints. The
aggregate organization projection also includes `categories: {spaces, settings}`;
each entry has its actual worker status. Aggregate pending keys are prefixed with
the scope, and aggregate restore counts sum the workers. Neither this projection
nor a successful manual sync establishes chat restoration completion.

First-restore coordination persists an owner/generation-bound record after successful
authenticated binding. `firstRestore` projects its explicit activity/status, real
phases and the phases still `remaining`; it completes once every enabled phase has
brought the account's data to this Mac: synced, or pending only on the browser's own
inbox, this Mac's uploads or its unsent chat deletions (accounts-sync.md 6.0, "When a
restore ends"). With no phase moving forward for two minutes it ends `needs-attention`.
Pauses, relaunches and unknown record versions cannot silently complete it.

The native first-restore presentation and onboarding state machine are implemented
in source. Initial remote-data presence is retained so local publication cannot be
misreported as a restore. Empty accounts still import; restored accounts skip Import
and customization. Native compilation, candidate and integrated UI acceptance remain. Source checks alone do not close either beta node.
