import Foundation

/// Owns the direct transport for a single preview. The next connection gets a fresh peer after a disconnect. One sealed
/// peer carries 64 streams (matching Mac `handler.ts:83`); a page that opens more gets another peer, up to `peerLimit`.
public actor RemotePreviewTransport {
    private let legacyOpen: @Sendable () async throws -> any PreviewByteStream
    private let connect: (@Sendable () async throws -> RemoteSealedConnection)?
    private let path: String
    private let onClose: @Sendable () async -> Void
    private var peers: [RemotePreviewPeer] = []
    /// Up to 256 connections at once (`peerLimit * RemotePreviewPeer.streamLimit`): enough for dev servers bursting parallel assets and HMR sockets.
    static let peerLimit = 4
    private var opening: Task<RemotePreviewPeer, any Error>?
    private var generation = 0
    private var closed = false

    init(path: String, legacyOpen: @escaping @Sendable () async throws -> any PreviewByteStream,
         connect: (@Sendable () async throws -> RemoteSealedConnection)?, onClose: @escaping @Sendable () async -> Void = {}) {
        self.path = path
        self.legacyOpen = legacyOpen
        self.connect = connect
        self.onClose = onClose
    }

    public func open() async throws -> any PreviewByteStream {
        try Task.checkCancellation()
        guard !closed else { throw CancellationError() }
        let generation = generation
        let stream: any PreviewByteStream
        if let connect {
            let socket = try await socket(using: connect)
            do {
                stream = try await RemotePreviewByteStream.connect(socket)
            } catch {
                socket.close()
                throw error
            }
        } else {
            stream = try await legacyOpen()
        }
        guard !Task.isCancelled, !closed, self.generation == generation else {
            stream.close()
            throw CancellationError()
        }
        return stream
    }

    public func close() async {
        guard !closed else { return }
        closed = true
        await disconnect()
        await onClose()
    }

    /// Backgrounding ends the sockets without ending the preview sheet's ability to open fresh ones later.
    func disconnect() async {
        generation += 1
        opening?.cancel()
        opening = nil
        let closing = peers
        peers = []
        for peer in closing { await peer.close() }
    }

    /// A stream on a peer with room, opening another peer when every one is full.
    private func socket(using connect: @escaping @Sendable () async throws -> RemoteSealedConnection) async throws -> any RemoteSocketTransport {
        while true {
            let generation = generation
            var open: [RemotePreviewPeer] = []
            for peer in peers where await peer.isOpen { open.append(peer) }
            guard self.generation == generation else { throw CancellationError() }
            peers = open
            for peer in open {
                if let socket = try await peer.openIfRoom() { return socket }
            }
            guard peers.count < Self.peerLimit else {
                throw RemoteError(code: "PREVIEW_BUSY", message: "This preview already has too many open connections.")
            }
            let peer = try await connected(using: connect)
            if let socket = try await peer.openIfRoom() { return socket }
        }
    }

    private func connected(using connect: @escaping @Sendable () async throws -> RemoteSealedConnection) async throws -> RemotePreviewPeer {
        let generation = generation
        guard !closed, self.generation == generation else { throw CancellationError() }
        if let opening {
            let peer = try await opening.value
            guard !Task.isCancelled, !closed, self.generation == generation else { throw CancellationError() }
            return peer
        }
        let opening = Task {
            let connection = try await connect()
            let peer = RemotePreviewPeer(connection: connection, path: self.path)
            if Task.isCancelled || self.generation != generation {
                await peer.close()
                throw CancellationError()
            }
            await peer.start()
            return peer
        }
        self.opening = opening
        defer { if self.generation == generation { self.opening = nil } }
        let peer = try await opening.value
        guard !closed, self.generation == generation else {
            await peer.close()
            throw CancellationError()
        }
        if !peers.contains(where: { $0 === peer }) { peers.append(peer) }
        try Task.checkCancellation()
        return peer
    }
}

/// One reader and one ordered writer for the sealed peer. Each SOCKS connection gets its own logical WS lifetime.
actor RemotePreviewPeer {
    static let streamLimit = 64
    private typealias Inbox = AsyncThrowingStream<String, any Error>
    private let connection: RemoteSealedConnection
    private let path: String
    private var streams: [String: Inbox.Continuation] = [:]
    private var reader: Task<Void, Never>?
    private var writer: Task<Void, any Error>?
    private(set) var isOpen = true

    init(connection: RemoteSealedConnection, path: String) {
        self.connection = connection
        self.path = path
    }

    func start() {
        reader = Task { await self.receive() }
    }

    /// A new stream, or nil when this peer is closed or already carries `streamLimit` streams (matching Mac `handler.ts`).
    func openIfRoom() async throws -> (any RemoteSocketTransport)? {
        guard isOpen, streams.count < Self.streamLimit else { return nil }
        let id = UUID().uuidString.lowercased()
        // Buffered data and acknowledgment frames each use one credit, plus their stream's control frames.
        let inbox = Inbox.makeStream(bufferingPolicy: .bufferingOldest(2 * RemotePreviewByteStream.maxWindow + 4))
        streams[id] = inbox.continuation
        try await transmit(id: id, direction: "open")
        if Task.isCancelled {
            await closeStream(id)
            throw CancellationError()
        }
        return Socket(peer: self, id: id, inbox: inbox.stream)
    }

    private func send(_ text: String, on id: String) async throws {
        guard streams[id] != nil else { throw RemoteSealError.unavailable }
        try await transmit(id: id, direction: "frame", payload: RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8)))
    }

    private func closeStream(_ id: String) async {
        guard let inbox = streams.removeValue(forKey: id) else { return }
        inbox.finish(throwing: CancellationError())
        // The peer remains usable by other sockets. A write error closes the physical peer.
        try? await transmit(id: id, direction: "close")
    }

    func close() async { await fail(RemoteSealError.unavailable) }

    private func transmit(id: String, direction: String, payload: JSONValue? = nil) async throws {
        guard isOpen else { throw RemoteSealError.unavailable }
        let path = path
        let connection = connection
        let previous = writer
        let write = Task {
            try await previous?.value
            try Task.checkCancellation()
            var frame: [String: JSONValue] = ["ch": "ws", "id": .string(id), "dir": .string(direction), "path": .string(path)]
            frame["payload"] = payload
            try await connection.send(ch: "ws", id: id, dir: direction, path: path, payload: .object(frame))
        }
        writer = write
        do { try await write.value } catch {
            await fail(error)
            throw error
        }
    }

    private func receive() async {
        do {
            while !Task.isCancelled {
                let frame = try await connection.receive()
                guard frame.ch == "ws", frame.path == path else { throw RemoteSealError.authentication }
                guard let inbox = streams[frame.id] else { continue }
                switch frame.dir {
                case "frame":
                    guard let value = frame.payload["payload"] else { throw RemoteSealError.malformed }
                    let text = String(decoding: try RemoteJSON.encoder.encode(value), as: UTF8.self)
                    if case .dropped = inbox.yield(text) { await closeStream(frame.id) }
                case "close":
                    streams[frame.id] = nil
                    inbox.finish(throwing: RemoteError.streamClosed(code: frame.payload["code"]?.int,
                                                                     reason: frame.payload["reason"]?.string) ?? RemoteSealError.unavailable)
                default:
                    throw RemoteSealError.malformed
                }
            }
        } catch {
            await fail(error)
        }
    }

    private func fail(_ error: any Error) async {
        guard isOpen else { return }
        isOpen = false
        reader?.cancel()
        writer?.cancel()
        for inbox in streams.values { inbox.finish(throwing: RemoteControl.sealedError(error)) }
        streams = [:]
        await connection.close()
    }

    private struct Socket: RemoteSocketTransport {
        let peer: RemotePreviewPeer
        let id: String
        let inbox: Inbox

        func send(_ text: String) async throws { try await peer.send(text, on: id) }

        func receive() async throws -> String {
            var iterator = inbox.makeAsyncIterator()
            guard let frame = try await iterator.next() else { throw RemoteSealError.unavailable }
            return frame
        }

        func close() { Task { await peer.closeStream(id) } }
    }
}
