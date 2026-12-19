import Foundation
import Testing
@testable import AuxRemote

/// A Mac that acts only for phones it paired itself, as the relay and the Mac word it.
@Suite("Pairing required")
struct PairingRequiredTests {
    static let message = "Pair this device with your Mac to use Remote Control."

    @Test func theRelayAndTheMacBothSayThisPhoneMustPair() async throws {
        for code in ["PAIRING_REQUIRED", "FORBIDDEN"] {
            let fake = FakeServer.make(credentials: signedIn()) { _ in .init(status: 403, body: ["error": .string(Self.message), "code": .string(code)]) }
            do {
                _ = try await fake.client.sessions(host: "h1")
                Issue.record("expected a refusal")
            } catch let error as RemoteError {
                #expect(error.isPairingRequired)
                #expect(!error.isUnsupported)
                #expect(RemoteControl.needsPairing(error))
            }
            #expect(fake.requests.count == 1)
            #expect(fake.sleeps.all.isEmpty)
            var asked = fake.client.pairingRequests.makeAsyncIterator()
            #expect(await asked.next() == "h1")
        }
    }

    @Test func aProcedureAnOlderMacLacksIsNotAPairingRefusal() {
        let error = RemoteError(code: "FORBIDDEN", status: 403, message: "Procedure is not allowlisted: tabs.list")
        #expect(error.isUnsupported)
        #expect(!error.isPairingRequired)
        #expect(!RemoteControl.needsPairing(error))
        #expect(!RemoteControl.needsPairing(RemoteError.network))
        #expect(!RemoteControl.needsPairing(RemoteSealError.unavailable))
        #expect(RemoteControl.needsPairing(RemoteSealError.revoked))
        #expect(!RemoteControl.needsPairing(RemoteSealError.unconfirmedPairing))
    }

    @Test func startingAChatStopsAtThePairingRefusal() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(status: 403, body: ["error": .string(Self.message), "code": "FORBIDDEN"]) }
        do {
            _ = try await fake.client.createAndPrompt(host: "h1", text: "hello")
            Issue.record("expected a refusal")
        } catch let error as RemoteError {
            #expect(error.isPairingRequired)
        }
        #expect(fake.requests.map(\.path) == ["/remote/hosts/h1/trpc/remoteControl.status"])
    }

    @Test func aStreamClosedForWantOfPairingSaysSo() {
        #expect(RemoteError.streamClosed(code: 1008, reason: "PAIRING_REQUIRED")?.isPairingRequired == true)
        #expect(RemoteError.streamClosed(code: 1008, reason: "pairing required")?.isPairingRequired == true)
        #expect(RemoteError.streamClosed(code: 1008, reason: "path not allowlisted") == nil)
        #expect(RemoteError.streamClosed(code: 1012, reason: "host disconnected") == nil)
        #expect(RemoteError.streamClosed(code: 1000, reason: "PAIRING_REQUIRED") == nil)
        #expect(RemoteError.streamClosed(code: nil, reason: nil) == nil)
        // The relay turning one stream away for the minute's opens: it waits 10 s, doubling up to a minute.
        #expect(RemoteError.streamClosed(code: 1013, reason: "RATE_LIMITED")?.code == "RATE_LIMITED")
        #expect(RemoteError.streamClosed(code: 1013, reason: "RATE_LIMITED")?.retryDelay(attempt: 0) == .seconds(10))
        #expect(RemoteError.streamClosed(code: 1013, reason: "RATE_LIMITED")?.retryDelay(attempt: 2) == .seconds(40))
        #expect(RemoteError.streamClosed(code: 1013, reason: "RATE_LIMITED")?.retryDelay(attempt: 5) == .seconds(60))
        #expect(RemoteError.streamClosed(code: 1013, reason: "stream overloaded") == nil)
        #expect(RemoteError.streamClosed(code: 1008, reason: "RATE_LIMITED") == nil)
    }

    @Test func anUnconfirmedStreamRefusalPreservesItsAccountAndOrigin() async throws {
        let credentials = signedIn()
        let fake = FakeServer.make(credentials: credentials) { _ in .init(body: [:]) }
        let started = ContinuousClock.now
        let closed = ClosedSocket(error: RemoteSealError.unconfirmedPairing)
        let socket = await fake.client.watching(closed, host: "h2")
        let opened = ContinuousClock.now
        await #expect(throws: RemoteSealError.unconfirmedPairing) { try await socket.receive() }
        var notices = fake.client.pairingNotices.makeAsyncIterator()
        let notice = try #require(await notices.next())
        #expect(notice.account == credentials.user.id)
        #expect(notice.host == "h2")
        #expect(started <= notice.started && notice.started <= opened)
        #expect(!notice.confirmed)
    }

    @Test func aClosedStreamAsksForPairingLikeARefusedCall() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: [:]) }
        let closed = ClosedSocket(error: RemoteError.streamClosed(code: 1008, reason: "pairing required")!)
        let socket = RemoteChatSocket(transport: await fake.client.watching(closed, host: "h2"))
        do {
            for try await _ in socket.frames {}
            Issue.record("expected the stream to fail")
        } catch let error as RemoteError {
            #expect(error.isPairingRequired)
        }
        var asked = fake.client.pairingRequests.makeAsyncIterator()
        #expect(await asked.next() == "h2")
    }
}

private struct ClosedSocket: RemoteSocketTransport {
    let error: any Error
    func receive() async throws -> String { throw error }
    func send(_ text: String) async throws { throw error }
    func close() {}
}
