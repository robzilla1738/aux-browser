import Foundation
import Testing
import Synchronization
@testable import AuxAI

struct StubResponse: Sendable {
    var status = 200
    var headers = ["content-type": "text/event-stream"]
    var body: Data
    /// Small chunks split lines and UTF-8 characters across reads.
    var chunkSize = 7
    /// Drops the connection with this error after sending the body.
    var dropWith: URLError.Code?
    /// Sent after `tailDelay`, then `onTail` runs: a stream that pauses before it ends.
    var tail: Data?
    var tailDelay: Duration = .zero
    var onTail: (@Sendable () -> Void)?

    init(status: Int = 200, headers: [String: String] = ["content-type": "text/event-stream"], body: Data, chunkSize: Int = 7, dropWith: URLError.Code? = nil, tail: Data? = nil, tailDelay: Duration = .zero, onTail: (@Sendable () -> Void)? = nil) {
        self.status = status
        self.headers = headers
        self.body = body
        self.chunkSize = chunkSize
        self.dropWith = dropWith
        self.tail = tail
        self.tailDelay = tailDelay
        self.onTail = onTail
    }
}

struct CapturedRequest: Sendable {
    var url: URL?
    var method: String?
    var headers: [String: String]
    var body: Data

    var json: [String: Any] {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
    }
}

/// Routes requests by their API key, so parallel tests each get their own canned reply.
final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    /// Each request takes the next response; the last one repeats.
    static let routes = Mutex<[String: [StubResponse]]>([:])
    static let captured = Mutex<[String: [CapturedRequest]]>([:])

    static func token(for request: URLRequest) -> String? {
        if let key = request.value(forHTTPHeaderField: "x-api-key") { return key }
        if let auth = request.value(forHTTPHeaderField: "Authorization"), auth.hasPrefix("Bearer ") { return String(auth.dropFirst(7)) }
        return nil
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let token = Self.token(for: request), let stub = Self.routes.withLock({ routes -> StubResponse? in
            guard let queue = routes[token], let first = queue.first else { return nil }
            if queue.count > 1 { routes[token] = Array(queue.dropFirst()) }
            return first
        }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let capture = CapturedRequest(
            url: request.url,
            method: request.httpMethod,
            headers: request.allHTTPHeaderFields ?? [:],
            body: request.httpBody ?? Self.read(request.httpBodyStream)
        )
        Self.captured.withLock { $0[token, default: []].append(capture) }

        let response = HTTPURLResponse(url: request.url!, statusCode: stub.status, httpVersion: "HTTP/1.1", headerFields: stub.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        var offset = 0
        while offset < stub.body.count {
            let end = min(offset + stub.chunkSize, stub.body.count)
            client?.urlProtocol(self, didLoad: stub.body.subdata(in: offset..<end))
            offset = end
        }
        if let code = stub.dropWith {
            client?.urlProtocol(self, didFailWithError: URLError(code))
            return
        }
        if let tail = stub.tail {
            let delay = Double(stub.tailDelay.components.seconds) + Double(stub.tailDelay.components.attoseconds) / 1e18
            DispatchQueue.global().asyncAfter(deadline: .now() + delay) { [self] in
                stub.onTail?()
                client?.urlProtocol(self, didLoad: tail)
                client?.urlProtocolDidFinishLoading(self)
            }
            return
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func read(_ stream: InputStream?) -> Data {
        guard let stream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return data
    }
}

/// One stubbed provider conversation with a unique key.
struct Harness {
    let provider: AIProviderKind
    let key: String
    let service: AIService

    init(_ provider: AIProviderKind, stub: StubResponse) {
        self.init(provider, stubs: [stub])
    }

    init(_ provider: AIProviderKind, stubs: [StubResponse]) {
        let key = "test-\(UUID().uuidString)"
        self.provider = provider
        self.key = key
        StubURLProtocol.routes.withLock { $0[key] = stubs }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        service = AIService(keys: InMemoryKeyStore([provider: "  \(key)\n"]), session: URLSession(configuration: configuration))
    }

    init(_ provider: AIProviderKind, fixture: String, status: Int = 200, contentType: String = "text/event-stream") throws {
        try self.init(provider, stub: StubResponse(status: status, headers: ["content-type": contentType], body: Fixture.data(fixture)))
    }

    var requests: [CapturedRequest] { StubURLProtocol.captured.withLock { $0[key] ?? [] } }

    func collect(system: String = "Be brief.", messages: [AIMessage] = [AIMessage(role: .user, text: "Hi")], model: String = "test-model") async throws -> String {
        try await Harness.collect(service.stream(system: system, messages: messages, model: AIModelChoice(provider: provider, modelID: model)))
    }

    static func collect(_ stream: AsyncThrowingStream<String, Error>) async throws -> String {
        var text = ""
        for try await delta in stream { text += delta }
        return text
    }
}

enum Fixture {
    static func data(_ name: String) throws -> Data {
        let url = URL(fileURLWithPath: name)
        let resource = try #require(Bundle.module.url(
            forResource: url.deletingPathExtension().lastPathComponent,
            withExtension: url.pathExtension,
            subdirectory: "Fixtures"
        ))
        return try Data(contentsOf: resource)
    }

    static func text(_ name: String) throws -> String {
        String(decoding: try data(name), as: UTF8.self)
    }
}

import Testing
