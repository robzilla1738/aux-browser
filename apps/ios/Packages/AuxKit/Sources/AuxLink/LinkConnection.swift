import AuxCore
import Foundation
import Network

/// One authenticated Aux Link session. Owns the socket, the cipher state and request bookkeeping.
actor LinkConnection {
    enum Event: Sendable {
        case snapshot(LinkSnapshot)
    }

    /// A started agent turn or browse, with the events the Mac pushes for it.
    struct Run<Started: Sendable, Event: Sendable>: Sendable {
        let started: Started
        let events: AsyncThrowingStream<Event, Error>
    }

    private enum Delivery {
        case notMine, yielded, ended
    }

    /// Feeds one run's events to its stream.
    private struct RunSink: Sendable {
        let event: String
        let deliver: @Sendable (Data) -> Delivery
        let finish: @Sendable (Error?) -> Void
    }

    private enum Pending {
        case plain(CheckedContinuation<Data, Error>)
        /// `start` reads the response, resumes the caller and returns the run to register.
        case run(start: @Sendable (Data) -> (key: String, sink: RunSink)?, fail: @Sendable (Error) -> Void)

        func fail(_ error: Error) {
            switch self {
            case .plain(let continuation): continuation.resume(throwing: error)
            case .run(_, let fail): fail(error)
            }
        }
    }

    /// Mac-pushed events. Finishes when the connection closes for any reason.
    nonisolated let events: AsyncStream<Event>
    private nonisolated let eventSink: AsyncStream<Event>.Continuation

    private let socket: LinkSocket
    private var codec = LinkFrameCodec()
    private var session: LinkSecureSession?
    private var nextRequestID = 1
    private var pending: [Int: Pending] = [:]
    private var timers: [Int: Task<Void, Never>] = [:]
    private var runs: [String: RunSink] = [:]
    private(set) var isClosed = false

    private init(socket: LinkSocket) {
        self.socket = socket
        (events, eventSink) = AsyncStream.makeStream()
    }

    /// Connects, runs the handshake and starts reading. Cancelling the calling task tears the socket down.
    static func open(
        endpoint: NWEndpoint,
        handshake: LinkHandshake,
        expectedMacID: String?,
        connectTimeout: TimeInterval,
        handshakeTimeout: TimeInterval
    ) async throws -> (LinkConnection, WelcomeMessage) {
        let socket = LinkSocket(endpoint: endpoint)
        return try await withTaskCancellationHandler {
            do {
                try await socket.start(timeout: connectTimeout)
            } catch let error as LinkError {
                throw error
            } catch {
                throw LinkError.notConnected
            }
            try Task.checkCancellation()
            let connection = LinkConnection(socket: socket)
            do {
                let welcome = try await connection.handshake(handshake, expectedMacID: expectedMacID, timeout: handshakeTimeout)
                await connection.startReceiving()
                return (connection, welcome)
            } catch {
                await connection.close()
                throw error
            }
        } onCancel: {
            socket.cancel()
        }
    }

    private func handshake(_ handshake: LinkHandshake, expectedMacID: String?, timeout: TimeInterval) async throws -> WelcomeMessage {
        let expiry = LinkOnce()
        let watchdog = Task { [socket] in
            try? await Task.sleep(for: .seconds(timeout))
            if !Task.isCancelled, expiry.claim() { socket.cancel() }
        }
        defer { watchdog.cancel() }
        do {
            socket.send(try LinkFrameCodec.frame(handshake.clientHello))
            var established = try handshake.receiveServerHello(try await readFrame(), expectedMacID: expectedMacID)
            socket.send(try LinkFrameCodec.frame(established.authFrame))
            let welcome = try handshake.receiveWelcome(try await readFrame(), established: &established)
            guard expiry.claim() else { throw LinkError.timedOut }
            session = established.session
            return welcome
        } catch {
            if expiry.isClaimed { throw LinkError.timedOut }
            if let error = error as? LinkError { throw error }
            if error is LinkProtocolError || error is NWError { throw LinkError.notConnected }
            throw LinkError.handshakeFailed(error.localizedDescription)
        }
    }

    private func readFrame() async throws -> Data {
        while true {
            if let frame = try codec.nextFrame() { return frame }
            codec.append(try await socket.receive())
        }
    }

    private func startReceiving() {
        Task { await receiveLoop() }
    }

    private func receiveLoop() async {
        do {
            while !isClosed {
                let frame = try await readFrame()
                guard let plaintext = try session?.open(frame) else { break }
                handle(plaintext)
            }
        } catch {}
        close()
    }

    private func handle(_ message: Data) {
        let decoder = LinkJSON.decoder()
        guard let header = try? decoder.decode(IncomingHeader.self, from: message) else { return }
        if let id = header.id, header.method == nil {
            resolve(id, message: message, error: header.error, decoder: decoder)
        } else if let event = header.event {
            handleEvent(event, message: message, decoder: decoder)
        }
    }

    private func resolve(_ id: Int, message: Data, error: RemoteErrorBody?, decoder: JSONDecoder) {
        timers.removeValue(forKey: id)?.cancel()
        guard let entry = pending.removeValue(forKey: id) else { return }
        if let error {
            entry.fail(LinkError.remote(code: error.code, message: error.message))
            return
        }
        switch entry {
        case .plain(let continuation):
            continuation.resume(returning: message)
        case .run(let start, _):
            // Registered before the next frame is read, so no event for this run can slip past.
            if let (key, sink) = start(message) { runs[key] = sink }
        }
    }

    private func handleEvent(_ name: String, message: Data, decoder: JSONDecoder) {
        switch name {
        case "state.snapshot":
            if let snapshot = try? decoder.decode(EventEnvelope<LinkSnapshot>.self, from: message).data {
                eventSink.yield(.snapshot(snapshot))
            }
        default:
            for (key, run) in runs where run.event == name {
                switch run.deliver(message) {
                case .notMine:
                    continue
                case .yielded:
                    return
                case .ended:
                    runs.removeValue(forKey: key)
                    run.finish(nil)
                    return
                }
            }
        }
    }

    private func forgetRun(_ key: String) {
        runs.removeValue(forKey: key)
    }

    /// Sends a request and returns the whole response message.
    func request<Params: Encodable & Sendable>(_ method: String, _ params: Params, timeout: TimeInterval = 10) async throws -> Data {
        try Task.checkCancellation()
        let (id, payload) = try prepare(method, params)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                dispatch(id, payload, entry: .plain(continuation), timeout: timeout)
            }
        } onCancel: {
            Task { await self.cancelPending(id) }
        }
    }

    func call<Params: Encodable & Sendable, Result: Decodable & Sendable>(
        _ method: String, _ params: Params, as _: Result.Type, timeout: TimeInterval = 10
    ) async throws -> Result {
        let message = try await request(method, params, timeout: timeout)
        do {
            return try LinkJSON.decoder().decode(ResultEnvelope<Result>.self, from: message).result
        } catch {
            throw LinkError.remote(code: "internal", message: "The Mac's reply to \(method) didn't make sense.")
        }
    }

    /// Sends a request that starts a run, then routes that run's `event` events to the returned stream
    /// until one of them is final or the connection closes.
    func startRun<Params: Encodable & Sendable, Started: LinkRunStarted, Payload: LinkRunPayload>(
        _ method: String,
        _ params: Params,
        event: String,
        started _: Started.Type,
        payload _: Payload.Type,
        timeout: TimeInterval = 10
    ) async throws -> Run<Started, Payload.Event> {
        try Task.checkCancellation()
        let (id, payload) = try prepare(method, params)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let start: @Sendable (Data) -> (key: String, sink: RunSink)? = { [weak self] message in
                    guard let started = try? LinkJSON.decoder().decode(ResultEnvelope<Started>.self, from: message).result else {
                        continuation.resume(throwing: LinkError.remote(code: "internal", message: "The Mac's reply to \(method) didn't make sense."))
                        return nil
                    }
                    let key = "\(event) \(started.runID)"
                    let (stream, sink) = AsyncThrowingStream<Payload.Event, Error>.makeStream()
                    sink.onTermination = { [weak connection = self] _ in
                        Task { await connection?.forgetRun(key) }
                    }
                    continuation.resume(returning: Run(started: started, events: stream))
                    return (key, RunSink(
                        event: event,
                        deliver: { message in
                            guard let data = try? LinkJSON.decoder().decode(EventEnvelope<Payload>.self, from: message).data,
                                  data.runID == started.runID else { return .notMine }
                            if let event = data.event { sink.yield(event) }
                            return data.isFinal ? .ended : .yielded
                        },
                        finish: { error in
                            if let error { sink.finish(throwing: error) } else { sink.finish() }
                        }
                    ))
                }
                dispatch(id, payload, entry: .run(start: start, fail: { continuation.resume(throwing: $0) }), timeout: timeout)
            }
        } onCancel: {
            Task { await self.cancelPending(id) }
        }
    }

    private func prepare<Params: Encodable>(_ method: String, _ params: Params) throws -> (Int, Data) {
        guard !isClosed else { throw LinkError.notConnected }
        let id = nextRequestID
        nextRequestID += 1
        return (id, try LinkJSON.encoder().encode(RequestEnvelope(id: id, method: method, params: params)))
    }

    private func dispatch(_ id: Int, _ payload: Data, entry: Pending, timeout: TimeInterval) {
        guard !Task.isCancelled else {
            entry.fail(CancellationError())
            return
        }
        guard !isClosed, session != nil else {
            entry.fail(LinkError.notConnected)
            return
        }
        // Validate the sealed frame size before sealing so `session.sendCounter` never advances for an unsent frame.
        guard !payload.isEmpty, payload.count <= LinkFrameCodec.maxFrameLength - LinkSecureSession.tagLength else {
            entry.fail(LinkError.remote(code: "bad_request", message: "That request is too large to send."))
            return
        }
        do {
            let sealed = try session!.seal(payload)
            socket.send(try LinkFrameCodec.frame(sealed))
        } catch {
            entry.fail(LinkError.remote(code: "bad_request", message: "That request is too large to send."))
            return
        }
        pending[id] = entry
        timers[id] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(timeout))
            guard !Task.isCancelled else { return }
            await self?.expire(id)
        }
    }

    private func expire(_ id: Int) {
        timers.removeValue(forKey: id)
        pending.removeValue(forKey: id)?.fail(LinkError.timedOut)
    }

    private func cancelPending(_ id: Int) {
        timers.removeValue(forKey: id)?.cancel()
        pending.removeValue(forKey: id)?.fail(CancellationError())
    }

    func close() {
        guard !isClosed else { return }
        isClosed = true
        socket.cancel()
        let activeTimers = timers.values
        timers.removeAll()
        activeTimers.forEach { $0.cancel() }
        let waiting = pending.values
        pending.removeAll()
        waiting.forEach { $0.fail(LinkError.notConnected) }
        let open = runs.values
        runs.removeAll()
        open.forEach { $0.finish(LinkError.notConnected) }
        eventSink.finish()
    }
}
