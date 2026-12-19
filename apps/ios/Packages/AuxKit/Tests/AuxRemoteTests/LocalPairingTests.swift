import Foundation
import Network
import Synchronization
import Testing
@testable import AuxRemote

/// Pairing with one Mac only, without an Aux account: what the link, the hello and the routes do.
@Suite("Pairing with this Mac only")
struct LocalPairingTests {
    static func local(_ mac: FakeMac) -> RemotePairedHost {
        RemotePairedHost(hostID: mac.hostID, hostName: "Studio", relayHostID: RemoteControl.localHostID(mac.hostID), accountID: mac.accountID,
                         publicKey: mac.key.publicKey.x963Representation, addresses: [], port: 21530, scope: "local")
    }

    @Test func aLinkWithoutARelayHostIsForThisMacOnly() throws {
        let mac = FakeMac()
        let local = try RemotePairingInvitation(url: mac.invitation(addresses: "192.168.1.4", relayHost: false))
        #expect(local.isThisMacOnly)
        #expect(local.addresses == ["192.168.1.4"])
        #expect(try !RemotePairingInvitation(url: mac.invitation(addresses: "192.168.1.4")).isThisMacOnly)
    }

    @Test func theHelloSaysLocalWhenPairingAndResuming() async throws {
        let mac = FakeMac(), phone = RelayPairingTests.phone(), host = Self.local(mac)
        let pairing = FakeRelay(mac: mac)
        try await RemoteControl.pair(over: pairing, with: host, identity: phone, secret: mac.secret, custody: .memory(), name: "iPhone")
        #expect(pairing.fromPhone.first?["scope"]?.string == "local")
        #expect(pairing.fromPhone.first?["mode"]?.string == "pair")
        let resuming = FakeRelay(mac: mac)
        let connection = try await RemoteControl.resume(host, identity: phone, custody: .memory()) { resuming }
        await connection.close()
        #expect(resuming.fromPhone.first?["scope"]?.string == "local")
        #expect(resuming.fromPhone.first?["mode"]?.string == "resume")
    }

    @Test func aLocalMacIsNeverAskedThroughTheRelay() async throws {
        let store = RemotePairStore(service: "org.example.aux.LocalPairingTest.\(UUID())")
        let host = Self.local(FakeMac())
        try store.save(host)
        defer { try? store.forget(host.relayHostID) }
        // Kept apart from the account's pairings, and listed as this phone's own.
        #expect(try store.pairedHost(host.relayHostID) == host)
        #expect(try store.pairedHost(host.hostID) == nil)
        #expect(try store.localHosts() == [host])

        // Signed out: no sign-in is asked for, and nothing reaches the relay or the API.
        let fake = FakeServer.make(pairStore: store) { _ in .init(body: [:]) }
        #expect(await fake.client.account == RemoteControl.localAccount)
        await #expect(throws: RemoteError.localUnreachable) {
            try await fake.client.call("sessions.list", host: host.relayHostID)
        }
        await #expect(throws: RemoteError.localOnly) {
            try await fake.client.startPreviewAlerts(UUID(), account: RemoteControl.localAccount, host: host.relayHostID, chat: "c1")
        }
        #expect(fake.requests.isEmpty)
    }

    @Test func tcpStartWaitsThroughWaitingStateInsteadOfFailingImmediately() async throws {
        // `.waiting` (e.g. while iOS waits on Local Network permission) must stay pending rather than failing right away.
        if case .pending = RemoteTCP.StartState.of(.waiting(.posix(.ENETDOWN))) {} else {
            Issue.record("Expected .waiting to remain .pending")
        }
        if case .ready = RemoteTCP.StartState.of(.ready) {} else {
            Issue.record("Expected .ready to settle as .ready")
        }
        if case .failed = RemoteTCP.StartState.of(.failed(.posix(.ECONNRESET))) {} else {
            Issue.record("Expected .failed to settle as .failed")
        }
        if case .failed = RemoteTCP.StartState.of(.cancelled) {} else {
            Issue.record("Expected .cancelled to settle as .failed")
        }

        // Open a real loopback listener, verify RemoteTCP.start succeeds against it, then close it so the port refuses
        // connections (entering `.waiting(ECONNREFUSED)`) and verify RemoteTCP.start waits out the bounded timeout.
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        let queue = DispatchQueue(label: "org.example.aux.local-pairing-tcp-test")
        let settled = Mutex(false)
        let port: NWEndpoint.Port = try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if settled.withLock({ let was = $0; $0 = true; return !was }), let port = listener.port {
                        continuation.resume(returning: port)
                    }
                case .failed(let error):
                    if settled.withLock({ let was = $0; $0 = true; return !was }) {
                        continuation.resume(throwing: error)
                    }
                default: break
                }
            }
            listener.newConnectionHandler = { connection in
                connection.start(queue: queue)
            }
            listener.start(queue: queue)
        }

        let live = RemoteTCP(host: "127.0.0.1", port: port.rawValue)
        try await live.start(timeout: 2)
        live.close()

        let cancelled = AsyncStream<Void>.makeStream()
        listener.stateUpdateHandler = { state in
            if case .cancelled = state {
                cancelled.continuation.yield()
                cancelled.continuation.finish()
            }
        }
        listener.cancel()
        var cancelIterator = cancelled.stream.makeAsyncIterator()
        _ = await cancelIterator.next()

        // Dialing a closed loopback port transitions NWConnection to `.waiting(ECONNREFUSED)`; `start` must wait out
        // the bounded timeout rather than failing immediately on `.waiting`.
        let waiting = RemoteTCP(host: "127.0.0.1", port: port.rawValue)
        defer { waiting.close() }
        let start = ContinuousClock.now
        await #expect(throws: RemoteSealError.unavailable) {
            try await waiting.start(timeout: 0.15)
        }
        let elapsed = ContinuousClock.now - start
        #expect(elapsed >= .milliseconds(100))
    }
}
