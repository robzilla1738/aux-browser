import Foundation

/// The way a sealed session reaches its Mac, best last: the relay, the Mac's tailnet (a 100.64/10 or fd7a:115c:a1e0::/48
/// address, or its Tailscale Serve URL), or the network both are on.
enum RemoteRoutePath: Int, Comparable, Sendable {
    case relay, tailnet, lan
    static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
}

/// When a channel on a worse route looks for a better one. Pure, so the whole policy is tested as logic.
enum RemoteRouteUpgrade {
    enum Trigger: Sendable {
        /// The channel just opened, or a recovery just put it back in use.
        case opened
        /// A call is about to go on it.
        case used
        /// The phone's network path changed (Wi-Fi ↔ cellular, a VPN up or down).
        case pathChanged
        /// The Mac was seen on this network (Bonjour).
        case nearby
        /// The Mac's status listed different addresses.
        case addressesChanged
    }

    /// The route to look for instead of `current`, or nil to stay. A relay channel looks for any direct route; a tailnet
    /// one looks for the network the phone and the Mac share, when the phone is on one, on anything but a call: calls
    /// come often, and the tailnet already reaches the Mac directly.
    static func goal(from current: RemoteRoutePath, trigger: Trigger, reach: RemoteLocalReach) -> RemoteRoutePath? {
        guard considers(current, trigger: trigger) else { return nil }
        return current == .relay ? .tailnet : reach.lan ? .lan : nil
    }

    /// Whether `trigger` could move a channel on `current` at all, before the network path is read.
    static func considers(_ current: RemoteRoutePath, trigger: Trigger) -> Bool {
        switch current {
        case .lan: false
        case .relay: true
        case .tailnet: trigger != .used
        }
    }

    /// Whether `trigger` is news about the network, so a direct route that failed before is worth trying again now rather
    /// than after its backoff.
    static func resetsBackoff(_ trigger: Trigger) -> Bool {
        switch trigger {
        case .opened, .used: false
        case .pathChanged, .nearby, .addressesChanged: true
        }
    }
}

/// How the ways to a Mac race. The network both are on and the tailnet start together; within each, the next address
/// starts when the one before it fails or after `step` (Happy Eyeballs, RFC 8305). The relay starts `relayHeadStart`
/// later, or as soon as every direct way has failed.
enum RemoteRouteRace {
    static let step: Duration = .milliseconds(150)
    static let relayHeadStart: Duration = .milliseconds(200)

    /// Groups that start together, each in the order it is tried.
    static func groups(_ targets: [RemoteDirectProbe.Target]) -> [[RemoteDirectProbe.Target]] {
        let lan = targets.filter { $0.path == .lan }, tailnet = targets.filter { $0.path == .tailnet }
        return [lan, tailnet].filter { !$0.isEmpty }
    }

    private enum Event<Connection: Sendable>: Sendable {
        case finished(group: Int, index: Int, Connection?)
        case failed(any Error)
        case due(group: Int, index: Int)
    }

    /// The first of `groups` that `attempt` connects, and its target. An attempt that gives nil failed and lets the next in
    /// its group start; one that throws ends the race with its error (a refusal that stops every fallback, or cancellation).
    /// A connection that opens after another won is given to `discard`.
    static func first<Target: Sendable, Connection: Sendable>(
        _ groups: [[Target]], step: Duration = step,
        attempt: @escaping @Sendable (Target) async throws -> Connection?,
        discard: @escaping @Sendable (Connection) async -> Void
    ) async throws -> (Target, Connection)? {
        try await withThrowingTaskGroup(of: Event<Connection>.self) { tasks in
            var next = groups.map { _ in 0 }
            func launch(_ group: Int) {
                let index = next[group]
                guard index < groups[group].count else { return }
                next[group] += 1
                let target = groups[group][index]
                tasks.addTask {
                    do { return .finished(group: group, index: index, try await attempt(target)) } catch { return .failed(error) }
                }
                if next[group] < groups[group].count {
                    tasks.addTask {
                        try? await Task.sleep(for: step)
                        return .due(group: group, index: index)
                    }
                }
            }
            groups.indices.forEach(launch)
            var winner: (Target, Connection)?, failure: (any Error)?
            while let event = try await tasks.next() {
                let racing = winner == nil && failure == nil
                switch event {
                case .finished(let group, let index, let connection?):
                    if racing {
                        winner = (groups[group][index], connection)
                        tasks.cancelAll()
                    } else {
                        await discard(connection)
                    }
                case .finished(let group, let index, nil), .due(let group, let index):
                    // The next in its group starts once, whichever comes first: this one failing or its step passing.
                    if racing, next[group] == index + 1 { launch(group) }
                case .failed(let error):
                    if racing {
                        failure = error
                        tasks.cancelAll()
                    }
                }
            }
            if let failure { throw failure }
            if Task.isCancelled {
                if let winner { await discard(winner.1) }
                throw CancellationError()
            }
            return winner
        }
    }
}

extension RemoteDirectProbe.Target {
    var path: RemoteRoutePath {
        switch self {
        case .address(let address): RemoteLocalReach.isTailnet(address) ? .tailnet : .lan
        case .tailscaleServe: .tailnet
        case .bonjour: .lan
        }
    }
}
