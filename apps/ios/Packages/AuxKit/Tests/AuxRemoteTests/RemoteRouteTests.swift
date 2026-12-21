import Foundation
import Network
import Synchronization
import Testing
@testable import AuxRemote

/// How the phone picks and improves its route to a Mac, and gets its channel back after the background or a network
/// change: as logic, with the routes as closures.
@Suite("Routes to a Mac")
struct RemoteRouteTests {
    private static let wifi = RemoteLocalReach(lan: true, tunnel: false), cellular = RemoteLocalReach(lan: false, tunnel: true)

    @Test func aRelayChannelLooksForAnyDirectRouteOnEveryTrigger() {
        for trigger in [RemoteRouteUpgrade.Trigger.opened, .used, .pathChanged, .nearby, .addressesChanged] {
            #expect(RemoteRouteUpgrade.goal(from: .relay, trigger: trigger, reach: Self.cellular) == .tailnet)
            #expect(RemoteRouteUpgrade.goal(from: .lan, trigger: trigger, reach: Self.wifi) == nil)
        }
    }

    @Test func aTailnetChannelMovesToTheSharedNetworkOnlyWhenThePhoneIsOnOneAndNotOnEveryCall() {
        #expect(RemoteRouteUpgrade.goal(from: .tailnet, trigger: .opened, reach: Self.wifi) == .lan)
        #expect(RemoteRouteUpgrade.goal(from: .tailnet, trigger: .pathChanged, reach: Self.wifi) == .lan)
        #expect(RemoteRouteUpgrade.goal(from: .tailnet, trigger: .nearby, reach: Self.wifi) == .lan)
        #expect(RemoteRouteUpgrade.goal(from: .tailnet, trigger: .addressesChanged, reach: Self.wifi) == .lan)
        #expect(RemoteRouteUpgrade.goal(from: .tailnet, trigger: .used, reach: Self.wifi) == nil)
        #expect(RemoteRouteUpgrade.goal(from: .tailnet, trigger: .pathChanged, reach: Self.cellular) == nil)
    }

    @Test func newsAboutTheNetworkRetriesADirectRouteBeforeItsBackoffEnds() {
        #expect(RemoteRouteUpgrade.resetsBackoff(.pathChanged))
        #expect(RemoteRouteUpgrade.resetsBackoff(.nearby))
        #expect(RemoteRouteUpgrade.resetsBackoff(.addressesChanged))
        #expect(!RemoteRouteUpgrade.resetsBackoff(.opened))
        #expect(!RemoteRouteUpgrade.resetsBackoff(.used))
    }

    @Test func theSharedNetworkAndTheTailnetRaceTogetherEachInItsOwnOrder() throws {
        let serve = try #require(URL(string: "https://studio.tail1234.ts.net"))
        let targets: [RemoteDirectProbe.Target] = [.address("100.101.1.2"), .address("192.168.1.4"), .tailscaleServe(serve), .address("10.0.0.7")]
        #expect(RemoteRouteRace.groups(targets) == [[.address("192.168.1.4"), .address("10.0.0.7")], [.address("100.101.1.2"), .tailscaleServe(serve)]])
        #expect(RemoteRouteRace.groups([.address("100.101.1.2")]) == [[.address("100.101.1.2")]])
        #expect(RemoteRouteRace.groups([]).isEmpty)
    }

    private actor Log {
        var started: [String] = [], discarded: [String] = []
        func start(_ name: String) { started.append(name) }
        func discard(_ name: String) { discarded.append(name) }
    }

    @Test func theFirstRouteToConnectWinsAndTheNextInAGroupWaitsItsStep() async throws {
        let log = Log()
        let winner = try await RemoteRouteRace.first([["lan-1", "lan-2"], ["tailnet"]], step: .seconds(5), attempt: { name in
            await log.start(name)
            switch name {
            case "lan-1": try await Task.sleep(for: .milliseconds(20)); return name
            default: try await Task.sleep(for: .milliseconds(400)); return name
            }
        }, discard: { await log.discard($0) })
        #expect(winner?.0 == "lan-1")
        // Both groups started at once; the second address never did, as the first answered inside its step.
        #expect(Set(await log.started) == ["lan-1", "tailnet"])
    }

    @Test func aFailedRouteStartsTheNextInItsGroupAtOnceAndASlowOneAfterItsStep() async throws {
        let log = Log()
        let clock = ContinuousClock(), start = clock.now
        let failed = try await RemoteRouteRace.first([["dead", "live"]], step: .seconds(60), attempt: { name in
            await log.start(name)
            return name == "dead" ? nil : name
        }, discard: { await log.discard($0) })
        #expect(failed?.0 == "live")
        // Well short of the step it would otherwise wait, however busy the machine.
        #expect(clock.now - start < .seconds(30))

        let slow = try await RemoteRouteRace.first([["hanging", "live"]], step: .milliseconds(50), attempt: { name in
            if name == "hanging" { try await Task.sleep(for: .seconds(10)) }
            return name
        }, discard: { _ in })
        #expect(slow?.0 == "live")
    }

    @Test func aConnectionThatOpensAfterAnotherWonIsDiscarded() async throws {
        let log = Log()
        let winner = try await RemoteRouteRace.first([["fast"], ["late"]], attempt: { name in
            if name == "late" {
                // Ignores cancellation, as a handshake already under way can.
                try? await Task.sleep(for: .milliseconds(60))
            }
            return name
        }, discard: { await log.discard($0) })
        #expect(winner?.0 == "fast")
        #expect(await log.discarded == ["late"])
    }

    @Test func aRefusalThatStopsEveryFallbackEndsTheRace() async throws {
        await #expect(throws: RemoteSealError.revoked) {
            _ = try await RemoteRouteRace.first([["refused"], ["slow"]], attempt: { (name: String) -> String? in
                if name == "refused" { throw RemoteSealError.revoked }
                try await Task.sleep(for: .seconds(10))
                return name
            }, discard: { _ in })
        }
    }

    @Test func theRelayStartsAsSoonAsTheDirectRoutesHaveNothing() async throws {
        let (channel, wire) = try await Self.connection()
        let clock = ContinuousClock(), start = clock.now
        let won = try await RemoteControl.raceSealedRoutes(headStart: .seconds(10), direct: { nil }, relay: { channel })
        #expect(won === channel)
        #expect(clock.now - start < .seconds(5))
        await channel.close()
        #expect(wire.isClosed)
    }

    @Test func aDirectRouteThatAnswersWithinItsHeadStartMeansTheRelayIsNeverDialed() async throws {
        let (direct, _) = try await Self.connection()
        let relayDialed = Mutex(false)
        let won = try await RemoteControl.raceSealedRoutes(headStart: .milliseconds(200), direct: { direct }, relay: {
            relayDialed.withLock { $0 = true }
            return nil
        })
        #expect(won === direct)
        try await Task.sleep(for: .milliseconds(300))
        #expect(!relayDialed.withLock { $0 })
        await direct.close()
    }

    @Test func aSlowProbeLetsAFreshConnectionStartAfterItsHeadStartAndWin() async throws {
        let (existing, _) = try await Self.channel(holdUntil: 99)
        let (fresh, _) = try await Self.channel(holdUntil: 1)
        let clock = ContinuousClock(), start = clock.now
        let dialedAt = Mutex<Duration?>(nil)
        let winner = try await RemoteControl.raceExistingAndFresh(existing: existing, probe: { try await existing.probe(timeout: .seconds(5)) },
                                                                 headStart: .milliseconds(150), fresh: {
            dialedAt.withLock { $0 = clock.now - start }
            return fresh
        })
        guard case .fresh(let chosen)? = winner else { Issue.record("expected the fresh connection to win"); return }
        #expect(chosen === fresh)
        #expect(try #require(dialedAt.withLock { $0 }) >= .milliseconds(150))
        await existing.close()
        await fresh.close()
    }

    @Test func aChannelThatHandedItsSessionOverNeverWinsWithALateProbe() async throws {
        let (existing, _) = try await Self.channel(holdUntil: 1)
        let (fresh, _) = try await Self.channel(holdUntil: 1)
        let winner = try await RemoteControl.raceExistingAndFresh(existing: existing, probe: {
            // The answer arrives just as the channel ends for the fresh connection's reattach.
            await existing.close()
            return [:]
        }, headStart: .milliseconds(20), fresh: {
            try await Task.sleep(for: .milliseconds(30))
            return fresh
        })
        guard case .fresh(let chosen)? = winner else { Issue.record("expected the fresh connection to win"); return }
        #expect(chosen === fresh)
        await fresh.close()
    }

    @Test func comingBackWithinTheGraceKeepsEveryChannelAsItWas() async throws {
        let (channel, wire) = try await Self.channel(holdUntil: 1)
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channel, host: "mac-1")
        await client.suspend(grace: .seconds(30))
        // Still the foreground channel: calls go on it as before.
        #expect(await channel.accepts)
        #expect(try await channel.call("sessions.list", input: ["n": 1])["n"]?.int == 1)
        #expect(await client.resumeForeground())
        #expect(await channel.accepts)
        #expect(!wire.isClosed)
        // Back once: a second resume has no grace to come back within.
        #expect(await !client.resumeForeground())
        await channel.close()
    }

    @Test func afterTheGraceTheAppIsSuspendedAndResumingAsksForARecovery() async throws {
        let (channel, wire) = try await Self.channel(holdUntil: 1)
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channel, host: "mac-1")
        await client.suspend(grace: .milliseconds(30))
        // Idle when the grace ends, so it closes, as on an immediate suspend.
        #expect(await eventually { wire.isClosed })
        #expect(await !client.resumeForeground())
    }

    @Test func aChannelThatDiedDuringTheGraceAsksForARecovery() async throws {
        let (channel, _) = try await Self.channel(holdUntil: 1)
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channel, host: "mac-1")
        await client.suspend(grace: .seconds(30))
        await channel.close()
        #expect(await !client.resumeForeground())
    }

    private static func connection() async throws -> (RemoteSealedConnection, SealedMacWire) {
        let mac = FakeMac(), wire = SealedMacWire(mac: mac, holdUntil: 1)
        return (try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(), secret: mac.secret,
                                                      custody: .memory(), name: "Test"), wire)
    }

    private static func channel(holdUntil: Int) async throws -> (RemoteSealedChannel, SealedMacWire) {
        let mac = FakeMac(), wire = SealedMacWire(mac: mac, holdUntil: holdUntil)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(), secret: mac.secret,
                                                               custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection, route: .privateNetwork)
        await channel.start()
        return (channel, wire)
    }
}

private func eventually(within timeout: Duration = .seconds(5), _ condition: () async -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(5))
    }
    return await condition()
}
