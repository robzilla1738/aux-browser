import Foundation
import Network

/// One established stream to a Mac-owned preview. Each WebKit TCP connection opens its own stream.
public protocol PreviewByteStream: Sendable {
    func receive() async throws -> Data?
    func send(_ bytes: Data) async throws
    func didWriteReceivedBytes() async throws
    func finish() async throws
    func close()
}

/// A phone-local SOCKSv5 adapter for a single synthetic WebKit origin. It answers one host and port;
/// accepted sockets can only open the preview selected by the caller.
public actor PreviewSocksProxy {
    static let chunkLimit = 48 * 1024
    private static let queue = DispatchQueue(label: "org.example.aux.preview-proxy")
    private static let localAddress = NWEndpoint.Host("127.0.0.1")
    private let listener: NWListener
    private let host: String
    private let password = UUID().uuidString
    private let allowedPorts: Set<UInt16>
    private let open: @Sendable () async throws -> any PreviewByteStream
    private let onClose: @Sendable () async -> Void
    private struct Client {
        let connection: NWConnection
        let task: Task<Void, Never>
    }
    private var connections: [UUID: Client] = [:]
    private var closed = false

    private init(listener: NWListener, host: String, allowedPorts: Set<UInt16>,
                 open: @escaping @Sendable () async throws -> any PreviewByteStream, onClose: @escaping @Sendable () async -> Void) {
        self.listener = listener
        self.host = host.lowercased()
        self.allowedPorts = allowedPorts
        self.open = open
        self.onClose = onClose
    }

    public static func start(host: String, port: UInt16, additionalPorts: Set<UInt16> = [], onClose: @escaping @Sendable () async -> Void = {},
                             open: @escaping @Sendable () async throws -> any PreviewByteStream) async throws -> PreviewSocksProxy {
        let options = NWParameters.tcp
        options.requiredLocalEndpoint = .hostPort(host: localAddress, port: .any)
        let listener = try NWListener(using: options)
        let frames = AsyncThrowingStream<Void, any Error>.makeStream()
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready: frames.continuation.yield(); frames.continuation.finish()
            case .failed(let error): frames.continuation.finish(throwing: error)
            case .cancelled: frames.continuation.finish(throwing: CancellationError())
            default: break
            }
        }
        let proxy = PreviewSocksProxy(listener: listener, host: host, allowedPorts: additionalPorts.union([port]), open: open, onClose: onClose)
        listener.newConnectionHandler = { [weak proxy] connection in
            guard let proxy else { return connection.cancel() }
            Task { await proxy.accept(connection) }
        }
        listener.start(queue: queue)
        do {
            var iterator = frames.stream.makeAsyncIterator()
            guard try await iterator.next() != nil, listener.port != nil else { throw CancellationError() }
            return proxy
        } catch {
            await proxy.close()
            throw error
        }
    }

    var localPort: NWEndpoint.Port? { listener.port }

    public func configuration() throws -> ProxyConfiguration {
        guard !closed, let localPort = listener.port else { throw CancellationError() }
        var config = ProxyConfiguration(socksv5Proxy: .hostPort(host: Self.localAddress, port: localPort))
        config.applyCredential(username: "aux-preview", password: password)
        config.matchDomains = [host]
        config.allowFailover = false
        return config
    }

    public func close() async {
        if closed { return }
        closed = true
        listener.cancel()
        for client in connections.values {
            client.task.cancel()
            client.connection.cancel()
        }
        await onClose()
    }

    static let connectionLimit = RemotePreviewTransport.peerLimit * RemotePreviewPeer.streamLimit

    private func accept(_ connection: NWConnection) {
        // As many connections as the preview's sealed peers carry (`RemotePreviewTransport.peerLimit` × `RemotePreviewPeer.streamLimit`).
        guard !closed, connections.count < Self.connectionLimit else { return connection.cancel() }
        let id = UUID()
        let task = Task { await serve(connection, id: id) }
        connections[id] = Client(connection: connection, task: task)
    }

    private func serve(_ connection: NWConnection, id: UUID) async {
        defer {
            connections[id] = nil
            connection.cancel()
        }
        connection.start(queue: Self.queue)
        do {
            guard try await authorize(connection) else {
                try await Self.reply(2, to: connection)
                return
            }
            let stream: any PreviewByteStream
            do { stream = try await open() }
            catch {
                try await Self.reply(4, to: connection)
                throw error
            }
            defer { stream.close() }
            try Task.checkCancellation()
            try await Self.reply(0, to: connection)
            try await Self.pipe(connection, stream)
        } catch {
            // Closing the accepted connection is the SOCKS protocol's signal when the underlying stream fails.
        }
    }

    private func authorize(_ connection: NWConnection) async throws -> Bool {
        let timer = Task {
            try await Task.sleep(for: .seconds(5))
            connection.cancel()
        }
        defer { timer.cancel() }
        return try await Self.request(from: connection, host: host, allowedPorts: allowedPorts, password: password)
    }

    private static func request(from connection: NWConnection, host: String, allowedPorts: Set<UInt16>, password: String) async throws -> Bool {
        let hello = try await exact(2, from: connection)
        guard hello[0] == 5, hello[1] > 0 else { return false }
        let methods = try await exact(Int(hello[1]), from: connection)
        guard methods.contains(2) else {
            try await write(Data([5, 255]), to: connection)
            throw URLError(.userAuthenticationRequired)
        }
        try await write(Data([5, 2]), to: connection)
        let auth = try await exact(2, from: connection)
        guard auth[0] == 1, auth[1] > 0 else { throw URLError(.userAuthenticationRequired) }
        let user = try await exact(Int(auth[1]), from: connection)
        let passwordLength = try await exact(1, from: connection)
        guard let count = passwordLength.first, count > 0 else { throw URLError(.userAuthenticationRequired) }
        let suppliedPassword = try await exact(Int(count), from: connection)
        let authorized = user == Data("aux-preview".utf8) && suppliedPassword == Data(password.utf8)
        try await write(Data([1, authorized ? 0 : 1]), to: connection)
        guard authorized else { throw URLError(.userAuthenticationRequired) }
        guard try await exact(4, from: connection) == Data([5, 1, 0, 3]) else { return false }
        let length = try await exact(1, from: connection)
        guard let count = length.first, count > 0 else { return false }
        let name = try await exact(Int(count), from: connection)
        let wantedPort = try await exact(2, from: connection)
        return String(decoding: name, as: UTF8.self).lowercased() == host
            && allowedPorts.contains(UInt16(wantedPort[0]) << 8 | UInt16(wantedPort[1]))
    }

    private static func reply(_ status: UInt8, to connection: NWConnection) async throws {
        try await write(Data([5, status, 0, 1, 0, 0, 0, 0, 0, 0]), to: connection)
    }

    private static func exact(_ count: Int, from connection: NWConnection) async throws -> Data {
        guard let bytes = try await receive(from: connection, min: count, max: count), bytes.count == count else {
            throw URLError(.networkConnectionLost)
        }
        return bytes
    }

    private static func pipe(_ connection: NWConnection, _ stream: any PreviewByteStream) async throws {
        try await withThrowingTaskGroup(of: Void.self) { tasks in
            tasks.addTask {
                while let bytes = try await receive(from: connection, min: 1, max: chunkLimit) {
                    try await stream.send(bytes)
                }
                try await stream.finish()
            }
            tasks.addTask {
                while let bytes = try await stream.receive() {
                    try await write(bytes, to: connection)
                    try await stream.didWriteReceivedBytes()
                }
                try await write(nil, to: connection)
            }
            do { while try await tasks.next() != nil {} }
            catch {
                connection.cancel()
                stream.close()
                throw error
            }
        }
    }

    private static func receive(from connection: NWConnection, min: Int, max: Int) async throws -> Data? {
        try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: min, maximumLength: max) { bytes, _, complete, error in
                if let error { continuation.resume(throwing: error) }
                else if let bytes, !bytes.isEmpty { continuation.resume(returning: bytes) }
                else if complete { continuation.resume(returning: nil) }
                else { continuation.resume(throwing: URLError(.networkConnectionLost)) }
            }
        }
    }

    private static func write(_ bytes: Data?, to connection: NWConnection) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            connection.send(content: bytes, contentContext: bytes == nil ? .finalMessage : .defaultMessage,
                            isComplete: true, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            })
        }
    }
}
