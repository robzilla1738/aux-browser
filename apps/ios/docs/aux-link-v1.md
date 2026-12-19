# Pairing in development

**Aux Link** is the developer connection to the [local fixture server](../tools/aux-link-dev-server/README.md). Its Swift client is [AuxLink](../Packages/AuxKit/Sources/AuxLink). Use it to test local tab operations, agent approval, page reading and reconnect behavior without touching browser data. Each invitation pairs once. A successful connection can resume using the state created by that test.

**Remote Control** is the connection to a paired Aux desktop. Its Swift client is [AuxRemote](../Packages/AuxKit/Sources/AuxRemote). The [Mac runtime](../../daemon/src/remote) handles paired calls and the [shared service contract](../../../packages/service-channel) defines the service trust data. Direct and relayed connections use the paired client protocol. The local Aux Link server cannot stand in for a paired production Mac.

## Changing a protocol

1. Keep older clients and servers in mind when adding a field. Test missing fields, unknown values and unsupported capabilities.
2. For development-only Aux Link changes, update both implementations and run `node tools/aux-link-dev-server/vectors.mjs` from `apps/ios`.
3. For Remote Control, update the canonical protocol example and its corresponding SwiftPM resource in the same change. Run the [parity checks](../tools/shared-contract.test.mjs).
4. Exercise the new behavior in Swift and Node. Keep recordings, real invitations, personal devices and service credentials out of fixtures.
