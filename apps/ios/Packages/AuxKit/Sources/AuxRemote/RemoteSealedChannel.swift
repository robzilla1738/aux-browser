import Foundation
import Network
import Synchronization

/// One sealed connection to a Mac that every call shares. Opening a connection costs a handshake, and through the
/// relay a new channel that counts against its per-account limit, so a busy chat that refreshes often would otherwise
/// run into that limit and stall. The Mac keeps calls apart by their IDs, so many can be in flight at once
/// (apps/daemon/src/remote/direct-peer.ts). The chat and list streams ride it too, each a substream by its own ID as
/// the Mac and the relay already keep them (remote/handler.ts, relay-hub.ts); file transfers keep connections of their
/// own, so their bulk never counts against the relay's per-channel byte budget that every call here shares.
///
/// A channel ends when it has been idle for a while, when the app leaves the screen, or when the connection itself
/// fails. A call that goes unanswered times out by itself; its late answer is ignored so unrelated calls continue.
/// A working relay keeps serving while one task tries
/// the Mac's own network. After a successful upgrade, calls and streams already on the relay can still finish there.
actor RemoteSealedChannel {
    private struct Waiter {
        var path: String
        var continuation: CheckedContinuation<JSONValue, any Error>
        var deadline: Duration?
        var timer: Task<Void, Never>?
        var hardCeiling: ContinuousClock.Instant?
    }

    private struct SegmentedResponse {
        var path: String
        var total: Int
        var nextIndex: Int
        var data: Data
    }

    private typealias Inbox = AsyncThrowingStream<String, any Error>
    private struct Substream {
        var path: String
        var inbox: Inbox.Continuation
    }

    /// The relay takes 128 streams in one sealed channel (relay-hub.ts `LIMITS.channels`);
    /// 64 per shared channel leaves wide headroom while a stream beyond it gets a connection of its own.
    static let streamLimit = 64
    /// Frames a stream may hold unread. A chat's replay is at most 2048 (agent-chat.ts); one that falls this far behind is
    /// closed, and its reader reconnects from its cursor.
    static let streamBuffer = 4096
    /// Maximum reassembled UTF-8 size of one segmented RPC response (covers 32 MiB MCP App HTML + 16 MiB input + 16 MiB result).
    static let maxSegmentedResponseBytes = 72 * 1024 * 1024
    /// Maximum total buffered bytes across all concurrent partial segmented responses on one channel.
    static let maxChannelSegmentedBytes = 96 * 1024 * 1024
    /// Maximum chunk count for one segmented RPC response (`ceil(72 MiB / 512 KiB)`).
    static let maxSegmentedChunks = 144
    /// Hard total ceiling for an actively streaming segmented RPC response so a slow trickle can't extend a call forever.
    static let maxSegmentedTotalDuration: Duration = .seconds(180)
    /// The Mac pings every stream every 15 s, so a channel with streams that has heard nothing for this long is gone.
    private let streamSilence: Duration

    let route: RemoteProtection
    let openedAt = Date()
    private let connection: RemoteSealedConnection
    private let idleTimeout: Duration
    private var pending: [String: Waiter] = [:]
    private var segments: [String: SegmentedResponse] = [:]
    private var totalSegmentBytes = 0
    private var streams: [String: Substream] = [:]
    private var lastHeard = ContinuousClock.now
    private var reader: Task<Void, Never>?
    private var idle: Task<Void, Never>?
    /// Sends go out one after another: each frame's nonce is the next in order, and the Mac rejects one out of order.
    private var sending: Task<Void, Never>?
    private var retired = false
    /// Paused when iOS backgrounds Aux: rejects regular calls while backgrounded, closes immediately if idle,
    /// and can be probed and revived on foreground resume if its socket survived.
    private var backgroundPaused = false
    private var consecutiveTimeouts = 0
    private(set) var failure: (any Error)?
    /// What the Mac listed in `remoteControl.status` on this channel, once asked. It follows the Mac's relay link, so it
    /// holds for this channel only.
    private(set) var features: Set<RemoteFeature>?

    func remember(_ features: Set<RemoteFeature>) { self.features = features }
    /// Given what is left of a version 3 session when the channel ends with its transport (not for a refusal, a bad
    /// frame or sign-out), so the next channel can continue it.
    private let park: (@Sendable (RemoteReattachTicket) async -> Void)?
    /// Set when the session went to a reattach (`handOver`), which takes its ticket itself.
    private var handedOver = false

    nonisolated var path: RemoteRoutePath { connection.path }
    /// The ID a reattach of this channel's session would name, for a version 3 session.
    nonisolated var reattachSID: String? { connection.reattachKey?.sid }

    /// Whether a new call may use this channel.
    var accepts: Bool { failure == nil && !retired && !backgroundPaused }
    var isOpen: Bool { failure == nil }
    /// Whether a new stream may use this channel.
    var takesStream: Bool { accepts && streams.count < Self.streamLimit }
    private var isIdle: Bool { pending.isEmpty && streams.isEmpty }

    init(connection: RemoteSealedConnection, route: RemoteProtection = .sealedRelay, idleTimeout: Duration = .seconds(30),
         streamSilence: Duration = SilenceLimitedSocket.limit, park: (@Sendable (RemoteReattachTicket) async -> Void)? = nil) {
        self.connection = connection
        self.route = route
        self.idleTimeout = idleTimeout
        self.streamSilence = streamSilence
        self.park = park
    }

    func start() {
        reader = Task { await self.read() }
        scheduleIdle()
    }

    /// Sends one call and waits for its answer. A single slow call times out by itself so unrelated calls continue;
    /// consecutive timeouts with no inbound frames retire the channel so a silently dead socket is replaced.
    func call(_ procedure: String, input: JSONValue, deadline: Duration? = nil) async throws -> JSONValue {
        // Never sent: another channel can take it.
        guard accepts else { throw Self.notSent }
        idle?.cancel()
        let id = UUID().uuidString.lowercased()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let hardCeiling = deadline.map { ContinuousClock.now + $0 + Self.maxSegmentedTotalDuration }
                let timer = deadline.map { self.makeDeadlineTimer(id: id, after: $0) }
                pending[id] = Waiter(path: procedure, continuation: continuation, deadline: deadline, timer: timer, hardCeiling: hardCeiling)
                transmit(id: id, procedure: procedure, input: input)
            }
        } onCancel: {
            Task { await self.abandon(id) }
        }
    }

    private func makeDeadlineTimer(id: String, after duration: Duration) -> Task<Void, Never> {
        Task {
            try? await Task.sleep(for: duration)
            guard !Task.isCancelled else { return }
            self.expire(id)
        }
    }

    private func refreshDeadline(for id: String) {
        guard var waiter = pending[id], let deadline = waiter.deadline else { return }
        waiter.timer?.cancel()
        if let ceiling = waiter.hardCeiling {
            let remaining = ceiling - ContinuousClock.now
            guard remaining > .zero else {
                pending[id] = waiter
                expire(id)
                return
            }
            waiter.timer = makeDeadlineTimer(id: id, after: min(deadline, remaining))
        } else {
            waiter.timer = makeDeadlineTimer(id: id, after: deadline)
        }
        pending[id] = waiter
    }

    private func dropSegments(for id: String) {
        if let removed = segments.removeValue(forKey: id) {
            totalSegmentBytes = max(0, totalSegmentBytes - removed.data.count)
        }
    }

    /// Opens a stream to `path` on this channel, as a socket of its own to its reader.
    func openStream(path: String) async throws -> any RemoteSocketTransport {
        guard takesStream else { throw Self.notSent }
        idle?.cancel()
        let id = UUID().uuidString.lowercased()
        let (inbox, continuation) = Inbox.makeStream(bufferingPolicy: .bufferingOldest(Self.streamBuffer))
        streams[id] = Substream(path: path, inbox: continuation)
        do {
            try await transmit(stream: id, path: path, dir: "open")
        } catch {
            streams[id] = nil
            continuation.finish()
            throw error
        }
        return Stream(channel: self, id: id, inbox: inbox)
    }

    /// No new calls or streams; it closes once the ones in flight are done.
    func retire() {
        retired = true
        if isIdle { close() }
    }

    /// Leaves the screen: stops taking new calls, closes immediately if idle, and keeps active streams probe-ready
    /// so returning to the foreground can race this socket against a fresh connection.
    func pauseForBackground() {
        backgroundPaused = true
        if isIdle { close() }
    }

    /// Re-admits a background-paused channel after a resume probe confirms the socket is still live.
    func resumeFromBackground() -> Bool {
        guard failure == nil, !retired else { return false }
        backgroundPaused = false
        scheduleIdle()
        return true
    }

    /// Lightweight read-only liveness probe over this socket (allowed while background-paused) used during
    /// foreground-resume and network-change socket racing.
    func probe(timeout: Duration = .seconds(2)) async throws -> JSONValue {
        guard failure == nil, !retired else { throw Self.notSent }
        idle?.cancel()
        let id = UUID().uuidString.lowercased()
        let response = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let timer = makeDeadlineTimer(id: id, after: timeout)
                pending[id] = Waiter(path: "remoteControl.status", continuation: continuation, deadline: timeout, timer: timer, hardCeiling: nil)
                transmit(id: id, procedure: "remoteControl.status", input: [:])
            }
        } onCancel: {
            Task { await self.abandon(id) }
        }
        if let offered = try? RemoteControl.features(fromStatus: response) {
            remember(offered)
        }
        return response
    }

    func close() {
        fail(RemoteSealError.unavailable)
    }

    /// Ends the channel for a reattach of its session on a new transport: every call and stream on it ends as when its
    /// socket dies, its session seals nothing more, and what a reattach needs comes back. Nil when it already ended or
    /// isn't version 3.
    func handOver() async -> RemoteReattachTicket? {
        guard failure == nil else { return nil }
        handedOver = true
        fail(RemoteSealError.unavailable)
        return await connection.retire()
    }

    static let notSent = RemoteError(code: "RELAY_UNAVAILABLE", status: 503, message: "Couldn’t reach your Mac. Trying again.")

    private func transmit(id: String, procedure: String, input: JSONValue) {
        let previous = sending
        let connection = connection
        sending = Task {
            await previous?.value
            guard self.pending[id] != nil else { return }
            do {
                try await connection.send(ch: "rpc", id: id, dir: "req", path: procedure,
                                          payload: ["ch": "rpc", "id": .string(id), "dir": "req", "path": .string(procedure), "payload": input, "seg": true])
            } catch {
                self.sendFailed(id: id, error: error)
            }
        }
    }

    /// A request that never left can go again on a fresh channel; what it says about the channel ends it for everyone.
    private func sendFailed(id: String, error: any Error) {
        let known = RemoteControl.sealedFailure(error)
        let unsent: any Error = switch known {
        case let sealed as RemoteSealError where sealed != .unavailable: sealed
        case is CancellationError: CancellationError()
        case let remote as RemoteError where remote == .signedOut: remote
        default: Self.notSent
        }
        dropSegments(for: id)
        if let waiter = pending.removeValue(forKey: id) {
            waiter.timer?.cancel()
            waiter.continuation.resume(throwing: unsent)
        }
        fail(error)
    }

    private func read() async {
        while !Task.isCancelled {
            let frame: (ch: String, id: String, dir: String, path: String, payload: JSONValue)
            do {
                frame = try await connection.receive()
            } catch {
                fail(error)
                return
            }
            lastHeard = .now
            consecutiveTimeouts = 0
            if frame.ch == "ws" {
                guard deliver(frame) else { return }
                continue
            }
            guard frame.ch == "rpc", frame.dir == "res" else {
                fail(RemoteSealError.malformed)
                return
            }
            if let segValue = frame.payload["seg"] {
                guard let waiter = pending[frame.id] else {
                    dropSegments(for: frame.id)
                    continue
                }
                guard waiter.path == frame.path else {
                    dropSegments(for: frame.id)
                    let removed = pending.removeValue(forKey: frame.id)
                    removed?.timer?.cancel()
                    removed?.continuation.resume(throwing: RemoteSealError.authentication)
                    fail(RemoteSealError.authentication)
                    return
                }
                guard let object = segValue.object,
                      let index = object["i"]?.double.flatMap(Int.init(exactly:)),
                      let total = object["n"]?.double.flatMap(Int.init(exactly:)),
                      let encoded = object["data"]?.string,
                      total >= 2, total <= Self.maxSegmentedChunks,
                      index >= 0, index < total,
                      let chunk = Data(base64Encoded: encoded), !chunk.isEmpty else {
                    fail(RemoteSealError.malformed)
                    return
                }
                var assembly: SegmentedResponse
                if let existing = segments[frame.id] {
                    guard existing.path == frame.path, existing.total == total, index == existing.nextIndex else {
                        fail(RemoteSealError.malformed)
                        return
                    }
                    assembly = existing
                } else {
                    guard index == 0 else {
                        fail(RemoteSealError.malformed)
                        return
                    }
                    assembly = SegmentedResponse(path: frame.path, total: total, nextIndex: 0, data: Data())
                }
                guard assembly.data.count + chunk.count <= Self.maxSegmentedResponseBytes,
                      totalSegmentBytes + chunk.count <= Self.maxChannelSegmentedBytes else {
                    fail(RemoteSealError.malformed)
                    return
                }
                assembly.data.append(chunk)
                assembly.nextIndex += 1
                totalSegmentBytes += chunk.count
                if assembly.nextIndex < assembly.total {
                    segments[frame.id] = assembly
                    refreshDeadline(for: frame.id)
                    continue
                }
                segments.removeValue(forKey: frame.id)
                totalSegmentBytes = max(0, totalSegmentBytes - assembly.data.count)
                let reassembled: JSONValue
                do {
                    reassembled = try RemoteJSON.decoder.decode(JSONValue.self, from: assembly.data)
                } catch {
                    fail(RemoteSealError.malformed)
                    return
                }
                guard reassembled["ch"]?.string == "rpc",
                      reassembled["id"]?.string == frame.id,
                      reassembled["dir"]?.string == "res",
                      reassembled["path"]?.string == frame.path,
                      reassembled["seg"] == nil else {
                    fail(RemoteSealError.authentication)
                    return
                }
                guard let finished = pending.removeValue(forKey: frame.id) else { continue }
                finished.timer?.cancel()
                if let error = reassembled["error"] {
                    finished.continuation.resume(throwing: RemoteError(code: error["code"]?.string, message: error["message"]?.text ?? "Your Mac couldn't run that."))
                } else {
                    finished.continuation.resume(returning: reassembled["payload"] ?? .null)
                }
                settle()
                continue
            }
            // Reject mixing segmented and unsegmented frames for the same call ID.
            if segments[frame.id] != nil {
                fail(RemoteSealError.malformed)
                return
            }
            // An answer to a call that was given up on.
            guard let waiter = pending.removeValue(forKey: frame.id) else { continue }
            waiter.timer?.cancel()
            guard waiter.path == frame.path else {
                waiter.continuation.resume(throwing: RemoteSealError.authentication)
                fail(RemoteSealError.authentication)
                return
            }
            if let error = frame.payload["error"] {
                waiter.continuation.resume(throwing: RemoteError(code: error["code"]?.string, message: error["message"]?.text ?? "Your Mac couldn't run that."))
            } else {
                waiter.continuation.resume(returning: frame.payload["payload"] ?? .null)
            }
            settle()
        }
    }

    /// One stream's frame to its reader. False when the frame ended the channel.
    private func deliver(_ frame: (ch: String, id: String, dir: String, path: String, payload: JSONValue)) -> Bool {
        // A stream closed here may still have frames on the way.
        guard let stream = streams[frame.id] else { return true }
        guard stream.path == frame.path else {
            fail(RemoteSealError.authentication)
            return false
        }
        switch frame.dir {
        case "frame":
            guard let value = frame.payload["payload"], let encoded = try? RemoteJSON.encoder.encode(value) else { return true }
            if case .dropped = stream.inbox.yield(String(decoding: encoded, as: UTF8.self)) {
                closeStream(frame.id, error: RemoteError(code: "STREAM_OVERLOADED", status: 503, message: "Your Mac sent more than the app could keep up with."))
            }
        case "close":
            streams[frame.id] = nil
            stream.inbox.finish(throwing: RemoteError.streamClosed(code: frame.payload["code"]?.int, reason: frame.payload["reason"]?.string)
                                ?? RemoteSealError.unavailable)
            settle()
        default:
            fail(RemoteSealError.malformed)
            return false
        }
        return true
    }

    fileprivate func send(_ text: String, on id: String) async throws {
        guard let stream = streams[id] else { throw RemoteSealError.unavailable }
        let value = try RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8))
        try await transmit(stream: id, path: stream.path, dir: "frame", payload: value)
    }

    /// The reader is done with a stream. Its connection is said to be gone if nothing at all has come in for longer than the
    /// Mac leaves a stream without a ping: the stream went quiet because the whole channel did, so every call and stream
    /// on it starts over on a fresh one rather than wait out its own silence.
    fileprivate func closeStream(_ id: String, error: (any Error)? = nil) {
        guard let stream = streams.removeValue(forKey: id) else { return }
        stream.inbox.finish(throwing: error ?? RemoteSealError.unavailable)
        if ContinuousClock.now - lastHeard >= streamSilence {
            fail(RemoteSealError.unavailable)
            return
        }
        Task { try? await transmit(stream: id, path: stream.path, dir: "close") }
        settle()
    }

    /// A stream's frame out. Failing to send ends the channel, as a call's does.
    private func transmit(stream id: String, path: String, dir: String, payload: JSONValue? = nil) async throws {
        var envelope: [String: JSONValue] = ["ch": "ws", "id": .string(id), "dir": .string(dir), "path": .string(path)]
        envelope["payload"] = payload
        do {
            try await connection.send(ch: "ws", id: id, dir: dir, path: path, payload: .object(envelope))
        } catch {
            let told = RemoteControl.sealedError(error)
            fail(error)
            throw told
        }
    }

    private func abandon(_ id: String) {
        dropSegments(for: id)
        if let waiter = pending.removeValue(forKey: id) {
            waiter.timer?.cancel()
            waiter.continuation.resume(throwing: CancellationError())
        }
        settle()
    }

    /// A call that outlived its deadline is uncertain, not proof that every other call on the connection failed. Its
    /// authenticated answer is ignored if it arrives later; each other waiter keeps its own deadline. If calls keep
    /// timing out with zero inbound frames between them, retire the channel so a half-open socket isn't reused forever.
    private func expire(_ id: String) {
        dropSegments(for: id)
        guard let waiter = pending.removeValue(forKey: id) else { return }
        waiter.timer?.cancel()
        consecutiveTimeouts += 1
        waiter.continuation.resume(throwing: RemoteError(code: "HOST_RPC_TIMEOUT", status: 504, message: "Your Mac did not answer in time."))
        if consecutiveTimeouts >= 2 {
            retire()
        } else {
            settle()
        }
    }

    /// After a call or stream ends: a retired or background-paused channel with nothing left closes; an open one starts counting idle time.
    private func settle() {
        if (retired || backgroundPaused), isIdle { close() } else { scheduleIdle() }
    }

    private func scheduleIdle() {
        idle?.cancel()
        guard isIdle, failure == nil else { return }
        let timeout = idleTimeout
        idle = Task {
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            self.closeIfIdle()
        }
    }

    private func closeIfIdle() {
        if isIdle { close() }
    }

    private func fail(_ error: any Error) {
        guard failure == nil else { return }
        failure = error
        idle?.cancel()
        reader?.cancel()
        let waiting = pending, open = streams
        pending = [:]
        segments = [:]
        totalSegmentBytes = 0
        streams = [:]
        // Every call still waiting and every stream hears what ended the channel in words the retry policy knows.
        let told = RemoteControl.sealedError(error)
        for waiter in waiting.values {
            waiter.timer?.cancel()
            waiter.continuation.resume(throwing: told)
        }
        for stream in open.values { stream.inbox.finish(throwing: told) }
        guard !handedOver else { return }
        let connection = connection, park = Self.parks(after: error) ? park : nil
        Task {
            // Retired, not just closed: nothing is sealed under its counters again, which the ticket carries on from.
            if let ticket = await connection.retire() { await park?(ticket) }
        }
    }

    /// A channel that ended with its transport (dropped, idle, put away) leaves its session to reattach; one the Mac
    /// refused, that broke the protocol, or that ended with the account does not.
    static func parks(after error: any Error) -> Bool {
        switch RemoteControl.sealedFailure(error) {
        case let sealed as RemoteSealError: sealed == .unavailable
        case let remote as RemoteError: remote != .signedOut
        default: true
        }
    }

    /// One stream on the channel, as its reader sees it.
    private struct Stream: RemoteSocketTransport {
        let channel: RemoteSealedChannel
        let id: String
        let inbox: Inbox

        func receive() async throws -> String {
            var iterator = inbox.makeAsyncIterator()
            guard let text = try await iterator.next() else { throw RemoteSealError.unavailable }
            return text
        }

        func send(_ text: String) async throws { try await channel.send(text, on: id) }

        func close() { Task { await channel.closeStream(id) } }
    }
}

/// Stream opens through the relay to one Mac in the last minute. The relay takes 600 a minute from an account on a Mac,
/// whichever of its sealed channels they come on (relay-hub.ts `channelOpensPerMinute`), and up to 128 concurrent
/// channels (`LIMITS.channels`). Past that, a Mac with `sealed-refuse-v1` (708 and later) refuses the one stream and
/// the channel stays, up to 60 refusals a minute (`refusalsPerMinute`); an older Mac loses the channel the open came
/// on, with every call on it. The shared channel takes a stream while under `sharedBudget` (200); the rest get
/// connections of their own, where a refusal ends only that stream.
struct RelayStreamOpens: Sendable {
    static let sharedBudget = 200
    static let window: Duration = .seconds(60)
    /// How long the shared channel steps aside after the relay refuses a stream: 10 s, doubling while refusals keep
    /// coming, up to the relay's own minute. The relay counts other devices' opens too, so the phone can't know when
    /// room frees; a short first wait and a doubling one find it without hammering the relay.
    static func hold(afterRefusals count: Int) -> Duration { .seconds(min(60, 10 << min(max(count - 1, 0), 3))) }
    private var opens: [ContinuousClock.Instant] = []
    private var refusals = 0
    private var heldUntil: ContinuousClock.Instant?

    mutating func record(at now: ContinuousClock.Instant = .now) {
        prune(now)
        opens.append(now)
    }

    /// The relay turned a stream away: it has counted more opens than these (from this phone's other connections, or
    /// another device on the account). Streams still open on connections of their own meanwhile.
    mutating func refused(at now: ContinuousClock.Instant = .now) {
        if let heldUntil, now - heldUntil > Self.window { refusals = 0 }
        refusals += 1
        heldUntil = now + Self.hold(afterRefusals: refusals)
    }

    func sharedChannelHasRoom(at now: ContinuousClock.Instant = .now) -> Bool {
        if let heldUntil, now < heldUntil { return false }
        return opens.lazy.filter { now - $0 < Self.window }.count < Self.sharedBudget
    }

    private mutating func prune(_ now: ContinuousClock.Instant) {
        opens.removeAll { now - $0 >= Self.window }
    }
}

extension RemoteControl {
    /// The shared channel for calls to this Mac, opened on its best route when there isn't a live one.
    func rpcChannel(host: String) async throws -> RemoteSealedChannel? {
        let epoch = channelEpoch(for: host)
        if let recovering = recoveringChannels[host] {
            _ = await recovering.value
            try Task.checkCancellation()
            guard channelEpoch(for: host) == epoch else { throw RemoteSealedChannel.notSent }
        } else if rpcChannels[host] == nil, openingChannels[host] == nil, suspendedChannels[host] != nil {
            _ = await recoverChannel(host: host)
            try Task.checkCancellation()
            guard channelEpoch(for: host) == epoch else { throw RemoteSealedChannel.notSent }
        }
        if let channel = rpcChannels[host] {
            let accepts = await channel.accepts
            guard channelEpoch(for: host) == epoch else { throw RemoteSealedChannel.notSent }
            if accepts, rpcChannels[host] === channel {
                if channel.path != .lan { upgradeRPCChannel(host: host, replacing: channel, trigger: .used) }
                return channel
            }
            if let current = rpcChannels[host], current !== channel { return current }
            if rpcChannels[host] === channel { rpcChannels[host] = nil }
        }
        if let recovering = recoveringChannels[host] {
            _ = await recovering.value
            try Task.checkCancellation()
            guard channelEpoch(for: host) == epoch else { throw RemoteSealedChannel.notSent }
            if let channel = rpcChannels[host], await channel.accepts { return channel }
        }
        let opening = openChannel(host: host)
        let channel: RemoteSealedChannel?
        do { channel = try await opening.value } catch {
            // A call made right after this one fails opens anew.
            if openingChannels[host] == opening { openingChannels[host] = nil }
            throw error
        }
        try Task.checkCancellation()
        guard channelEpoch(for: host) == epoch else { throw RemoteSealedChannel.notSent }
        return channel
    }

    /// The channel to this Mac being opened, started now when none is: it continues the Mac's parked session when it
    /// can, and takes its place as the shared channel once it opens, whether or not anyone is waiting for it.
    @discardableResult
    func openChannel(host: String) -> Task<RemoteSealedChannel?, any Error> {
        if let opening = openingChannels[host] { return opening }
        let epoch = channelEpoch(for: host), reattach = reattachSource(host: host)
        let opening = Task { () -> RemoteSealedChannel? in
            guard let connection = try await self.fastestConnection(host: host, reattach: reattach) else { return nil }
            let channel = self.channel(on: connection, host: host)
            await channel.start()
            // Signed out or re-paired while it opened: it carries the old pairing, so it never takes a call.
            guard !Task.isCancelled, channelEpoch(for: host) == epoch else {
                await channel.close()
                throw RemoteSealedChannel.notSent
            }
            let displaced = rpcChannels[host]
            rpcChannels[host] = channel
            if let displaced, displaced !== channel { Task { await displaced.close() } }
            if channel.path != .lan { upgradeRPCChannel(host: host, replacing: channel, trigger: .opened) }
            return channel
        }
        openingChannels[host] = opening
        Task {
            _ = try? await opening.value
            if openingChannels[host] == opening { openingChannels[host] = nil }
        }
        return opening
    }

    /// Starts what the first call to this Mac needs without waiting for it: the sealed channel (continuing its parked
    /// session when it can) and the post-quantum service sessions its sign-in and relay use. A call made meanwhile waits
    /// for the same channel rather than opening another.
    public func prewarm(host: String) {
        for base in [endpoints.api, endpoints.relay] {
            if let service = services.channel(for: base) { Task { await service.prewarm() } }
        }
        if rpcChannels[host] != nil || recoveringChannels[host] != nil { return }
        if suspendedChannels[host] != nil {
            Task { await self.recoverChannel(host: host) }
        } else {
            openChannel(host: host)
        }
    }

    /// A shared channel on `connection`, which leaves its session for a reattach when it ends.
    func channel(on connection: RemoteSealedConnection, host: String) -> RemoteSealedChannel {
        let epoch = ticketEpoch
        return RemoteSealedChannel(connection: connection, route: connection.protection) { [weak self] ticket in
            await self?.park(ticket, host: host, epoch: epoch)
        }
    }

    /// Keeps a ticket while it is for the session the Mac keeps: the newest this phone made with it, under the same pairing.
    private func park(_ ticket: RemoteReattachTicket, host: String, epoch: Int) {
        guard epoch == ticketEpoch, newestSessions[host] == ticket.reattach.sid else { return }
        reattachTickets[host] = ticket
    }

    /// What a new channel to `host` continues: `existing`'s session (ended for it at the moment a transport is ready to
    /// carry the reattach), else the one parked, when the Mac takes a reattach and it is still the session the Mac keeps.
    func reattachSource(host: String, existing: RemoteSealedChannel? = nil) -> RemoteReattachSource {
        RemoteReattachSource { [weak self] in await self?.takeTicket(host: host, existing: existing) }
    }

    private func takeTicket(host: String, existing: RemoteSealedChannel?) async -> RemoteReattachTicket? {
        guard reattachMacs.contains(host), let newest = newestSessions[host] else { return nil }
        let parked = reattachTickets.removeValue(forKey: host)
        var ticket = parked
        if let existing, existing.reattachSID == newest, let live = await existing.handOver() { ticket = live }
        guard let ticket, !ticket.expired, ticket.reattach.sid == newestSessions[host], let paired = try? pairStore.pairedHost(host),
              ticket.host.hostID == paired.hostID, ticket.host.publicKey == paired.publicKey else { return nil }
        return ticket
    }

    /// What a Mac's status says about reattaching its sessions.
    func noteFeatures(_ offered: Set<RemoteFeature>, host: String) {
        if offered.contains(.sealedReattach) { reattachMacs.insert(host) } else { reattachMacs.remove(host) }
    }

    /// Looks for a better route than `current`'s when `trigger` calls for one (RemoteRouteUpgrade), and moves the shared
    /// channel there. Calls already on the old channel finish on it.
    func upgradeRPCChannel(host: String, replacing current: RemoteSealedChannel, trigger: RemoteRouteUpgrade.Trigger) {
        guard upgradingChannels[host] == nil, RemoteRouteUpgrade.considers(current.path, trigger: trigger) else { return }
        // A call starts nothing while the direct routes are cooling down after a failure.
        if !RemoteRouteUpgrade.resetsBackoff(trigger), !(directRouteState[host]?.mayAttempt(at: .now) ?? true) { return }
        let epoch = channelEpoch(for: host)
        upgradingChannels[host] = Task {
            defer { if channelEpoch(for: host) == epoch { upgradingChannels[host] = nil } }
            let reach = await RemoteLocalReach.current()
            guard let goal = RemoteRouteUpgrade.goal(from: current.path, trigger: trigger, reach: reach),
                  channelEpoch(for: host) == epoch, rpcChannels[host] === current else { return }
            if RemoteRouteUpgrade.resetsBackoff(trigger) {
                directRouteState[host] = RemoteDirectRouteState(preferred: directRouteState[host]?.preferred)
            }
            guard let connection = try? await privateConnection(host: host, upgrading: true, lanOnly: goal == .lan) else { return }
            let channel = self.channel(on: connection, host: host)
            await channel.start()
            guard !Task.isCancelled, channelEpoch(for: host) == epoch, rpcChannels[host] === current, channel.path > current.path else {
                await channel.close()
                return
            }
            rpcChannels[host] = channel
            routes[host] = channel.route
            await current.retire()
        }
    }

    private func cancelOpeningChannels(host: String? = nil) {
        if let host {
            hostChannelEpochs[host, default: 0] += 1
            if let probe = directProbes.removeValue(forKey: host) {
                Task { await probe.finish(.failure(CancellationError())) }
            }
            openingChannels.removeValue(forKey: host)?.cancel()
            upgradingChannels.removeValue(forKey: host)?.cancel()
            recoveringChannels.removeValue(forKey: host)?.cancel()
        } else {
            globalChannelEpoch += 1
            for probe in directProbes.values { Task { await probe.finish(.failure(CancellationError())) } }
            directProbes = [:]
            openingChannels.values.forEach { $0.cancel() }
            openingChannels = [:]
            upgradingChannels.values.forEach { $0.cancel() }
            upgradingChannels = [:]
            recoveringChannels.values.forEach { $0.cancel() }
            recoveringChannels = [:]
        }
    }

    /// Ends every shared channel, or one Mac's, after signing out or when its pairing changes, with every session kept
    /// for a reattach: one made under the old pairing or account is never continued.
    func closeChannels(host: String? = nil) {
        endBackgroundGrace()
        cancelOpeningChannels(host: host)
        ticketEpoch += 1
        if let host {
            reattachTickets[host] = nil
            newestSessions[host] = nil
        } else {
            reattachTickets = [:]
            newestSessions = [:]
            reattachMacs = []
        }
        let previews = previewTransports.filter { host == nil || $0.value.host == host }
        for (id, preview) in previews {
            previewTransports[id] = nil
            Task { await preview.transport.close() }
        }
        var closing = host.map { rpcChannels[$0].map { [$0] } ?? [] } ?? Array(rpcChannels.values)
        if let host {
            rpcChannels[host] = nil
            if let paused = suspendedChannels.removeValue(forKey: host) { closing.append(paused) }
        } else {
            closing.append(contentsOf: suspendedChannels.values)
            rpcChannels = [:]
            suspendedChannels = [:]
        }
        for channel in closing { Task { await channel.close() } }
    }

    /// The app left the screen. For `grace` (the time its background task gives it) every channel keeps working as in
    /// the foreground, so a quick trip to another app costs nothing; then, or at once with no grace, `suspend()`.
    /// End the background task after `grace`.
    public func suspend(grace: Duration) {
        endBackgroundGrace()
        guard grace > .zero else { return suspendChannels() }
        let id = UUID()
        backgroundGrace = (id, Task { [weak self] in
            try? await Task.sleep(for: grace)
            guard !Task.isCancelled else { return }
            await self?.backgroundGraceEnded(id)
        })
    }

    /// The app left the screen with no time to run: idle channels close at once (leaving their sessions to reattach),
    /// and active ones stop taking new calls while staying probe-ready, so coming back can race them against a new one.
    public func suspend() { suspend(grace: .zero) }

    /// The app is on screen again. True when it came back within `suspend(grace:)`'s grace and every channel it had still
    /// takes calls: nothing needs recovering. False otherwise; then recover each Mac's channel (`recoverChannel`).
    public func resumeForeground() async -> Bool {
        guard backgroundGrace != nil else { return false }
        endBackgroundGrace()
        guard !rpcChannels.isEmpty else { return false }
        for channel in rpcChannels.values where !(await channel.accepts) { return false }
        return true
    }

    private func backgroundGraceEnded(_ id: UUID) {
        guard backgroundGrace?.id == id else { return }
        backgroundGrace = nil
        suspendChannels()
    }

    private func endBackgroundGrace() {
        backgroundGrace?.task.cancel()
        backgroundGrace = nil
    }

    private func suspendChannels() {
        // One still opening would come up on a socket iOS is about to freeze, so it never takes a call either.
        cancelOpeningChannels()
        let active = rpcChannels
        rpcChannels = [:]
        var stale: [RemoteSealedChannel] = []
        for (host, channel) in active {
            if let previous = suspendedChannels.updateValue(channel, forKey: host), previous !== channel {
                stale.append(previous)
            }
        }
        for preview in previewTransports.values { Task { await preview.transport.disconnect() } }
        for channel in stale { Task { await channel.close() } }
        for channel in active.values { Task { await channel.pauseForBackground() } }
    }

    /// Gets this Mac's channel working again on foreground resume or a network change. A live probe on the channel it
    /// had gets `probeHeadStart` alone: answered, nothing new is dialed. Otherwise a new connection (continuing the
    /// session when it can, else a full handshake) races the probe, and the first to answer wins; the loser is closed.
    @discardableResult
    public func recoverChannel(host: String, networkChanged: Bool = false,
                               probeTimeout: Duration = .seconds(2)) async -> RemoteChannelRecoveryOutcome? {
        await recoverChannelInternal(host: host, networkChanged: networkChanged, probeTimeout: probeTimeout, freshChannel: nil)
    }

    /// Resets cached direct-route backoff after a network transition (Wi-Fi ↔ Cellular, VPN/Tailscale) and races
    /// the existing socket against a fresh connection for `host`.
    @discardableResult
    public func handleNetworkPathChange(host: String, probeTimeout: Duration = .seconds(2)) async -> RemoteChannelRecoveryOutcome? {
        await recoverChannel(host: host, networkChanged: true, probeTimeout: probeTimeout)
    }

    static let probeHeadStart: Duration = .milliseconds(150)

    @discardableResult
    func recoverChannelInternal(
        host: String,
        networkChanged: Bool,
        probeTimeout: Duration = .seconds(2),
        probeHeadStart: Duration = RemoteControl.probeHeadStart,
        freshChannel: (@Sendable () async throws -> RemoteSealedChannel?)? = nil
    ) async -> RemoteChannelRecoveryOutcome? {
        if networkChanged {
            let preferred = directRouteState[host]?.preferred
            directRouteState[host] = RemoteDirectRouteState(preferred: preferred)
            bonjourPreferred[host] = nil
            recoveringChannels.removeValue(forKey: host)?.cancel()
            openingChannels.removeValue(forKey: host)?.cancel()
        } else if let inFlight = recoveringChannels[host] {
            return await inFlight.value
        }

        let epoch = channelEpoch(for: host)
        let existing = rpcChannels[host] ?? suspendedChannels.removeValue(forKey: host)
        if existing == nil, freshChannel == nil {
            if !networkChanged, let opening = openingChannels[host] {
                if let channel = try? await opening.value {
                    return .fresh(channel.route)
                }
                return nil
            }
            guard (try? pairStore.pairedHost(host)) != nil else { return nil }
        }

        // Register `recoveringChannels[host]` synchronously before any suspension point so concurrent
        // `rpcChannel(host:)` calls coalesce onto this race instead of dialing a second socket.
        let task = Task<RemoteChannelRecoveryOutcome?, Never> { [weak self] in
            guard let self else { return nil }
            let openFresh: @Sendable () async throws -> RemoteSealedChannel? = freshChannel ?? { [weak self] in
                guard let self else { return nil }
                return try await self.openFreshChannel(host: host, epoch: epoch, existing: existing)
            }
            if let existing, await existing.isOpen {
                guard let winner = try? await Self.raceExistingAndFresh(
                    existing: existing,
                    probe: { try await existing.probe(timeout: probeTimeout) },
                    headStart: probeHeadStart,
                    fresh: openFresh
                ) else {
                    await self.finishFailedRecovery(existing: existing, host: host, epoch: epoch)
                    return nil
                }
                return await self.installRecoveryWinner(winner, replacing: existing, host: host, epoch: epoch,
                                                        trigger: networkChanged ? .pathChanged : .opened)
            }
            if let existing { await existing.close() }
            guard freshChannel != nil || (try? self.pairStore.pairedHost(host)) != nil else { return nil }
            guard let channel = try? await openFresh() else { return nil }
            return await self.installRecoveryWinner(.fresh(channel), replacing: nil, host: host, epoch: epoch,
                                                    trigger: networkChanged ? .pathChanged : .opened)
        }
        recoveringChannels[host] = task
        let outcome = await task.value
        if channelEpoch(for: host) == epoch, recoveringChannels[host] == task {
            recoveringChannels[host] = nil
        }
        return outcome
    }

    private func openFreshChannel(host: String, epoch: (global: Int, host: Int), existing: RemoteSealedChannel?) async throws -> RemoteSealedChannel? {
        guard let connection = try await fastestConnection(host: host, reattach: reattachSource(host: host, existing: existing)) else { return nil }
        let channel = channel(on: connection, host: host)
        await channel.start()
        guard !Task.isCancelled, channelEpoch(for: host) == epoch else {
            await channel.close()
            throw CancellationError()
        }
        return channel
    }

    private func finishFailedRecovery(existing: RemoteSealedChannel, host: String, epoch: (global: Int, host: Int)) async {
        guard channelEpoch(for: host) == epoch else { return }
        if rpcChannels[host] === existing { rpcChannels[host] = nil }
        await existing.close()
    }

    private func installRecoveryWinner(
        _ winner: ChannelRaceWinner,
        replacing existing: RemoteSealedChannel?,
        host: String,
        epoch: (global: Int, host: Int),
        trigger: RemoteRouteUpgrade.Trigger
    ) async -> RemoteChannelRecoveryOutcome? {
        guard channelEpoch(for: host) == epoch else {
            if case .fresh(let channel) = winner { await channel.close() }
            return nil
        }
        switch winner {
        case .existing(let channel, let status):
            guard await channel.resumeFromBackground() else { return nil }
            let displaced = rpcChannels[host]
            rpcChannels[host] = channel
            if let displaced, displaced !== channel { Task { await displaced.close() } }
            routes[host] = channel.route
            if let offered = try? Self.features(fromStatus: status) { noteFeatures(offered, host: host) }
            refreshStatusAddresses(status, host: host, channel: channel)
            if channel.path != .lan { upgradeRPCChannel(host: host, replacing: channel, trigger: trigger) }
            return .existing(channel.route)
        case .fresh(let channel):
            let displaced = rpcChannels[host]
            rpcChannels[host] = channel
            routes[host] = channel.route
            if let existing, existing !== channel { Task { await existing.close() } }
            if let displaced, displaced !== channel, displaced !== existing { Task { await displaced.close() } }
            if channel.path != .lan { upgradeRPCChannel(host: host, replacing: channel, trigger: trigger) }
            return .fresh(channel.route)
        }
    }

    private func refreshStatusAddresses(_ status: JSONValue, host: String, channel: RemoteSealedChannel) {
        guard let previous = try? pairStore.pairedHost(host),
              let refreshed = previous.withStatusAddresses(status),
              (try? pairStore.save(refreshed)) != nil else { return }
        let preferred = directRouteState[host]?.preferred.flatMap { refreshed.addresses.contains($0) ? $0 : nil }
        directRouteState[host] = RemoteDirectRouteState(preferred: preferred)
        if channel.path != .lan { upgradeRPCChannel(host: host, replacing: channel, trigger: .addressesChanged) }
    }

    enum ChannelRaceWinner: Sendable {
        case existing(RemoteSealedChannel, JSONValue)
        case fresh(RemoteSealedChannel)
    }

    /// Races a probe on `existing` against a `fresh` connection that starts `headStart` later, so a channel that answers
    /// at once costs no new connection. Whichever answers first wins, but never a channel that ended meanwhile (its session
    /// went to the fresh one's reattach). The loser is cancelled, and a fresh channel that opens after losing is closed.
    static func raceExistingAndFresh(
        existing: RemoteSealedChannel,
        probe: @escaping @Sendable () async throws -> JSONValue,
        headStart: Duration = RemoteControl.probeHeadStart,
        fresh: @escaping @Sendable () async throws -> RemoteSealedChannel?
    ) async throws -> ChannelRaceWinner? {
        try await withThrowingTaskGroup(of: ChannelRaceWinner?.self) { group in
            group.addTask {
                let status = try await probe()
                return .existing(existing, status)
            }
            group.addTask {
                if headStart > .zero { try await Task.sleep(for: headStart) }
                guard let channel = try await fresh() else { return nil }
                return .fresh(channel)
            }
            var winner: ChannelRaceWinner?
            var failure: (any Error)?
            while let result = await group.nextResult() {
                switch result {
                case .success(.existing(let channel, _)?) where !(await channel.isOpen):
                    break
                case .success(let candidate?):
                    if winner == nil && !Task.isCancelled {
                        winner = candidate
                        group.cancelAll()
                    } else if case .fresh(let late) = candidate {
                        await late.close()
                    }
                case .success(nil):
                    break
                case .failure(let error):
                    if error is CancellationError { break }
                    if failure == nil || error is RemoteSealError || (error as? RemoteError)?.isSignedOut == true {
                        failure = error
                    }
                }
            }
            if Task.isCancelled {
                if case .fresh(let channel)? = winner { await channel.close() }
                throw CancellationError()
            }
            if let winner { return winner }
            if let failure { throw failure }
            return nil
        }
    }
}

/// Which socket won a foreground-resume or network-path recovery race.
public enum RemoteChannelRecoveryOutcome: Sendable, Equatable {
    case existing(RemoteProtection)
    case fresh(RemoteProtection)

    public var route: RemoteProtection {
        switch self {
        case .existing(let route), .fresh(let route): route
        }
    }

    public var replacedSocket: Bool {
        if case .fresh = self { true } else { false }
    }
}

/// Observes meaningful iOS network path transitions (Wi-Fi ↔ Cellular, VPN/Tailscale, offline → online) while
/// Aux is in the foreground and fires only when the path actually changes to a satisfied route.
public final class RemoteNetworkPathMonitor: @unchecked Sendable {
    public struct Fingerprint: Equatable, Sendable {
        public var satisfied: Bool
        public var usesWiFi: Bool
        public var usesCellular: Bool
        public var usesWired: Bool
        public var usesOther: Bool
        public var isExpensive: Bool
        public var isConstrained: Bool

        public init(satisfied: Bool, usesWiFi: Bool, usesCellular: Bool, usesWired: Bool,
                    usesOther: Bool, isExpensive: Bool, isConstrained: Bool) {
            self.satisfied = satisfied
            self.usesWiFi = usesWiFi
            self.usesCellular = usesCellular
            self.usesWired = usesWired
            self.usesOther = usesOther
            self.isExpensive = isExpensive
            self.isConstrained = isConstrained
        }

        init(path: NWPath) {
            self.init(
                satisfied: path.status == .satisfied,
                usesWiFi: path.usesInterfaceType(.wifi),
                usesCellular: path.usesInterfaceType(.cellular),
                usesWired: path.usesInterfaceType(.wiredEthernet),
                usesOther: path.usesInterfaceType(.other),
                isExpensive: path.isExpensive,
                isConstrained: path.isConstrained
            )
        }
    }

    private struct State {
        var monitor: NWPathMonitor?
        var last: Fingerprint?
    }

    private let queue = DispatchQueue(label: "aux.remote.path-monitor")
    private let state = Mutex(State())

    public init() {}

    /// Pure transition check: records the first path silently and returns `true` only when a later path differs
    /// and is satisfied (ready to carry traffic).
    public static func shouldRecover(from previous: Fingerprint?, to next: Fingerprint) -> Bool {
        guard let previous else { return false }
        return next.satisfied && next != previous
    }

    public func start(onChange: @escaping @Sendable (Fingerprint) -> Void) {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let next = Fingerprint(path: path)
            let changed = self.state.withLock { current -> Bool in
                defer { current.last = next }
                return Self.shouldRecover(from: current.last, to: next)
            }
            if changed { onChange(next) }
        }
        let previous = state.withLock { current -> NWPathMonitor? in
            let old = current.monitor
            current.monitor = monitor
            current.last = nil
            return old
        }
        previous?.cancel()
        monitor.start(queue: queue)
    }

    public func stop() {
        let monitor = state.withLock { current -> NWPathMonitor? in
            let old = current.monitor
            current.monitor = nil
            current.last = nil
            return old
        }
        monitor?.cancel()
    }

    deinit { stop() }
}
