import Foundation
import Testing
@testable import AuxRemote

@Suite("Widgets over Remote Control")
struct WidgetRemoteTests {
    @Test func sealedWidgetReadsWritesAndEventsUseTheAdvertisedChannel() async throws {
        let host = "test-mac"
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1) { method, input in
            switch method {
            case "remoteControl.status":
                return .success(["capabilities": ["protocolVersion": 1,
                                                   "features": ["widgets-v1", "widgets-state-v1", "widgets-events-v1"]]])
            case "widgets.state":
                return .success(["version": 7, "values": ["note": "Mac"]])
            case "widgets.updateState":
                guard input == ["id": "note", "version": 7, "values": ["note": "Edited"]] else {
                    return .failure(RemoteError(code: "CONFLICT", message: "Stale"))
                }
                return .success(["version": 8, "values": ["note": "Edited"]])
            default: return .failure(RemoteError(code: "NOT_FOUND", message: "Unknown"))
            }
        }
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channel, host: host)
        let stream = try #require(try await client.widgetEvents(host: host))
        var events = stream.events.makeAsyncIterator()
        #expect(try await events.next() == .ready)
        let before = try await client.call("widgets.state", host: host, input: ["id": "note"], requiring: .widgetState)
        #expect(before["values"]?["note"] == "Mac")
        let edit: JSONValue = ["id": "note", "version": before["version"] ?? .null, "values": ["note": "Edited"]]
        let after = try await client.call("widgets.updateState", host: host, input: edit, requiring: .widgetState)
        #expect(after["version"] == 8)
        #expect(after["values"]?["note"] == "Edited")
        do {
            _ = try await client.call("widgets.updateState", host: host, input: ["id": "note", "version": 4], requiring: .widgetState)
            Issue.record("An overlapping edit must reach the caller as a conflict")
        } catch let error as RemoteError {
            #expect(error.code == "CONFLICT")
        }
        #expect(wire.calls == ["remoteControl.status", "widgets.state", "widgets.updateState", "widgets.updateState"])
        #expect(wire.hellos == 1)
        #expect(await channel.isOpen)
        stream.close()
        await channel.close()
    }

    @Test func oldMacRemainsConnectedAndReceivesOnlyTheLibraryRead() async throws {
        let mac = FakeMac()
        let status: JSONValue = ["capabilities": ["protocolVersion": 1, "features": ["widgets-v1"]]]
        let wire = SealedMacWire(mac: mac, holdUntil: 1, answers: [
            "remoteControl.status": status, "widgets.list": ["enabled": true, "widgets": []]
        ])
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channel, host: "test-mac")
        let stream = try await client.widgetEvents(host: "test-mac")
        #expect(stream == nil)
        await #expect(throws: RemoteControl.notOffered) {
            try await client.call("widgets.state", host: "test-mac", input: ["id": "note"], requiring: .widgetState)
        }
        let list = try await client.call("widgets.list", host: "test-mac", input: [:], requiring: .widgets)
        #expect(list["enabled"] == true)
        #expect(wire.calls == ["remoteControl.status", "widgets.list"])
        #expect(await channel.isOpen)
        await channel.close()
    }
}
