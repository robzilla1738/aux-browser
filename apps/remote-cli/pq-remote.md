# Portable CLI post-quantum Remote Control

The CLI uses `pq-remote.mjs` for key custody and `pq-admission.mjs` for migration. Version 3 sessions resume through `pq-v3-identity.mjs` and `pq-v3-client.mjs`.

## When a pairing moves

On a Node with ML-KEM-768 and ML-DSA-65 (`remotePqWorks()`: 24.7 or later; the Linux binary carries 24.22.2), each pairing migrates by itself. install.sh checks both: on Linux a Node with ML-KEM but not ML-DSA gets the Linux binary; elsewhere it still gets `aux.mjs`, which stays on version 2, as before. On Node 22 `aux.mjs` still loads and stays on version 2.

1. A resume is version 2 while the pairing has no committed binding. The Mac's hello carries `"pqUpgrade": true` when that session can take the migration. The flag is inside the transcript salt, so a relay can't add or strip it without breaking the session. Without it (an older Mac, an account pairing whose relay doesn't advertise `sealed-v3`, a Node without ML-DSA) nothing more is sent, unless this machine already holds a binding for the pairing or its route: then the session carries no calls and the CLI says to update Aux on the Mac.
2. Before it dials, a resume only reads custody (`current`); it adds the pairing's instance once the Mac has proved itself and offered the migration, so it writes nothing while the Mac's listener holds its handshake.
3. With it, the CLI runs the four signed stages (offer, accept, ack, commit) as `remoteControl.pqUpgrade` calls in that session, then the command. The Mac takes the command on the session that committed the binding, since both ML-DSA keys signed its transcript.
4. Every later resume of that pairing is version 3 only (`pq-v3-client.mjs`): both sides sign both hellos and the binding. Its handshake frames are up to 8,192 bytes; version 2 keeps 4,096.

`aux pair` does the same in the pairing session, after the Mac's approval: a new pairing is post-quantum before its first call, with the one approval. Its custody instance is made before the proof goes out, after which the Mac may approve, so a re-pair cut before `pairings.json` names it (a killed process, a lost welcome) leaves the pairing `pairings.json` still names to resume as a new instance on version 2 and move to the approval the Mac holds, with no other pairing.

A migration over a resume must present the Mac key of the route's latest committed binding (`hostKey`): a Mac's key never changes. A pairing pinned to one never runs calls over version 2. Only a pairing session, which its invitation's secret authenticates, may bind another. A pairing session the Mac approved is the owner's choice, so the instance it made (marked `paired.<route>.<n>.json` once the Mac's welcome verifies) is pinned to no earlier binding: after the owner reinstalls an older Aux on the Mac and runs `aux pair`, its calls run on version 2, and once the Mac is updated again it migrates over a resume, with no approval, to whatever key the Mac then signs with. Instances made before it, and any made after it by a resume (a `pairings.json` restored to an older pairing), stay pinned. A version 2 session without the Mac's offer never carries calls for an instance that has a binding of its own, pending or committed.

Nothing is asked of the person. A migration cut short (a killed process, a lost reply) is finished on the next connection with the same keys: the CLI's pending binding resumes on version 2 and runs the stages again, and the Mac's pending and commit are idempotent. A failure while migrating is `SESSION_INTERRUPTED` (retried, nothing was sent) or `PAIRING_FAILED` (a signature that doesn't verify). A Mac that answers the offer as an unknown call keeps the pairing on version 2. A pairing with a binding never runs ordinary calls over version 2 again; a Mac that no longer offers the migration is told to update (`UPDATE_REQUIRED`).

## Custody

`<AUX_CLI_HOME>/pq-remote/`, beside `pairings.json` and separate from it. `pairings.json` says which pairing is current; it never says which keys or approval a binding holds.

- `identity.<device>.json`: the device's ML-DSA-65 seed and public key, made once.
- `pairing.<sha256(route)>.<n>.json`: a pairing instance, the facts it was made with (device, Mac, relay host, account, local, the Mac's P-256 key, `pairedAt`). `pairing(route, facts)` returns the latest instance with exactly those facts or adds the next one. A re-pair by any CLI version changes `pairedAt`, so it is a new instance with no binding.
- `binding.<sha256(route)>.<n>.<pending|committed>.json`: the instance's binding, exact old and new keys, IDs, the Mac's approval scope and generation.

Every file is add-only: written to a temporary file opened exclusively, fsynced, linked into place, then the directory fsynced. The first writer wins and a different value is refused, so concurrent `aux` processes agree on one key, one instance and one binding, and a process killed at any point leaves either nothing or a complete file. A damaged file is refused, never replaced. `pairings.json` itself is changed under its own lock (`PAIRINGS_LOCKED`).

A lost or damaged identity file can't be recovered: the Mac's binding names that key, so the pairing must be paired again. The Mac answers the new key's offer with `PAIRING_REQUIRED`, and `aux` says so once ("must be paired again").

The folder is used only when it is this user's, open to no one else, writable, and on a filesystem with hard links (`openRemotePqCustody`, which says which of these failed). Otherwise (a read-only home, a container, a mounted folder that ignores permissions or belongs to another user) there is no custody: pairings stay on version 2 with no migration, as on a Node without ML-DSA, and the Mac goes on refusing version 2 calls of any pairing it bound. When it refuses one (`UPDATE_REQUIRED`), the CLI names the folder and what is wrong with it, once, in place of the Mac's update message (`PQ_CUSTODY_UNUSABLE`); nothing was sent.

## Transcript

Each signature preimage starts with ASCII `Aux remote PQ migration v1\0` and one stage byte: `0x01` offer, `0x02` accept, `0x03` acknowledge, `0x04` commit. The offer carries, in this exact order: the 32-byte version 2 `keys.salt`; the 65-byte old client and host P-256 public keys; the device ID, Mac pairing identity ID and relay enrollment host ID, each as a four-byte unsigned big-endian length and UTF-8 bytes (zero length for a local pairing); an eight-byte unsigned big-endian account ID; the client's 1,952-byte ML-DSA public key; its 32-byte nonce. Accept adds the Mac's exact approval scope (length and UTF-8), an eight-byte generation, the Mac's 1,952-byte ML-DSA key and its 32-byte nonce, and ends with `SHA-256(offer preimage || offer signature)`. Acknowledge adds `SHA-256(accept preimage || accept signature)`; commit adds `SHA-256(acknowledge preimage || acknowledge signature)`. Each signature is ML-DSA-65's 3,309 raw bytes. [`pq-migration-vector.json`](pq-migration-vector.json) pins each stage's preimage hash for the Mac and phone.

## Evidence

`node --test apps/remote-cli/*.test.mjs` covers custody (concurrent processes, a kill before and after the link, re-pair instances, damage), both admission modes and the published bundle loading on Node 22. The real-process journeys (relay in workerd, Mac processes at this release and public 767, the bundled CLI and the SEA's CommonJS main on Node 24) are listed in the contract's "Live" section.
