import Foundation

/// A paired preview socket. Each consumer acknowledges chunks after writing them to its local connection.
actor RemotePreviewByteStream: PreviewByteStream {
    static let directUnavailable = RemoteError(
        code: "PREVIEW_DIRECT_UNAVAILABLE", message: "Connect to this Mac on your local network or Tailscale to open its preview."
    )
    private static let malformed = RemoteError(code: "PREVIEW_PROTOCOL", message: "The Mac sent an unreadable project preview.")
    static let maxWindow = 8
    private let socket: any RemoteSocketTransport
    private let window: Int
    private let data: (stream: AsyncThrowingStream<Data, any Error>, continuation: AsyncThrowingStream<Data, any Error>.Continuation)
    private var sending = false
    private var sentUnacknowledged = 0
    private var receivedUnacknowledged = 0
    private var waiting: (remaining: Int, continuation: CheckedContinuation<Void, any Error>)?
    private var sendFailure: (any Error)?
    private var sentEnd = false
    private var receivedEnd = false

    private init(_ socket: any RemoteSocketTransport, window: Int) {
        self.socket = socket
        self.window = window
        self.data = AsyncThrowingStream.makeStream(bufferingPolicy: .bufferingOldest(window))
    }

    static func connect(_ socket: any RemoteSocketTransport) async throws -> RemotePreviewByteStream {
        let timer = Task {
            try await Task.sleep(for: .seconds(8))
            socket.close()
        }
        defer { timer.cancel() }
        let value = try await withTaskCancellationHandler {
            try await frame(from: socket)
        } onCancel: {
            socket.close()
        }
        if value["op"]?.string == "error" { throw replyError(value) }
        guard value["op"]?.string == "ready" else { throw malformed }
        // A Mac without a credit offer still runs one chunk at a time.
        let window = min(maxWindow, max(1, value["window"]?.int ?? 1))
        let channel = RemotePreviewByteStream(socket, window: window)
        if window > 1 { try await channel.sendFrame(["op": "window", "chunks": .number(Double(window))]) }
        Task { await channel.readFrames() }
        return channel
    }

    func receive() async throws -> Data? {
        var iterator = data.stream.makeAsyncIterator()
        return try await iterator.next()
    }

    func didWriteReceivedBytes() async throws {
        guard receivedUnacknowledged > 0 else { throw Self.malformed }
        receivedUnacknowledged -= 1
        try await sendFrame(["op": "ack"])
    }

    func send(_ bytes: Data) async throws {
        guard !sentEnd, !sending, !bytes.isEmpty, bytes.count <= PreviewSocksProxy.chunkLimit else { throw Self.malformed }
        if let sendFailure { throw sendFailure }
        sending = true
        defer { sending = false }
        sentUnacknowledged += 1
        try await sendFrame(["op": "data", "data": .string(bytes.base64EncodedString())])
        try await waitForAcknowledgments(remaining: window - 1)
    }

    func finish() async throws {
        guard !sentEnd, !sending else { throw Self.malformed }
        sentEnd = true
        try await waitForAcknowledgments(remaining: 0)
        try await sendFrame(["op": "end"])
    }

    nonisolated func close() { socket.close() }

    private func waitForAcknowledgments(remaining: Int) async throws {
        if let sendFailure { throw sendFailure }
        guard sentUnacknowledged > remaining else { return }
        try await withCheckedThrowingContinuation { waiting = (remaining, $0) }
    }

    private func readFrames() async {
        do {
            while !Task.isCancelled {
                let value = try await Self.frame(from: socket)
                switch value["op"]?.string {
                case "data":
                    guard !receivedEnd, receivedUnacknowledged < window, let body = value["data"]?.string,
                          let bytes = Data(base64Encoded: body), !bytes.isEmpty,
                          bytes.count <= PreviewSocksProxy.chunkLimit, bytes.base64EncodedString() == body else { throw Self.malformed }
                    receivedUnacknowledged += 1
                    if case .dropped = data.continuation.yield(bytes) { throw Self.malformed }
                case "ack":
                    guard sentUnacknowledged > 0 else { throw Self.malformed }
                    sentUnacknowledged -= 1
                    if let waiting, sentUnacknowledged <= waiting.remaining {
                        self.waiting = nil
                        waiting.continuation.resume()
                    }
                case "end":
                    guard !receivedEnd, receivedUnacknowledged == 0 else { throw Self.malformed }
                    receivedEnd = true
                    data.continuation.finish()
                case "error":
                    throw Self.replyError(value)
                default:
                    throw Self.malformed
                }
                if sentEnd && receivedEnd && sentUnacknowledged == 0 { return }
            }
            throw CancellationError()
        } catch {
            data.continuation.finish(throwing: error)
            sendFailure = error
            let waiting = self.waiting
            self.waiting = nil
            waiting?.continuation.resume(throwing: error)
            close()
        }
    }

    private func sendFrame(_ value: JSONValue) async throws {
        try await socket.send(String(decoding: RemoteJSON.encoder.encode(value), as: UTF8.self))
    }

    private static func frame(from socket: any RemoteSocketTransport) async throws -> JSONValue {
        let text = try await socket.receive()
        // The encoder may escape base64 forward slashes.
        guard text.utf8.count <= PreviewSocksProxy.chunkLimit * 3 else { throw malformed }
        return try RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8))
    }

    private static func replyError(_ value: JSONValue) -> RemoteError {
        RemoteError(code: "PREVIEW_UNAVAILABLE",
                    message: value["message"]?.string ?? "Your Mac couldn’t open this project preview.")
    }
}
